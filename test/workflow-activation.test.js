import assert from 'node:assert/strict';
import test from 'node:test';
import { EventEmitter } from 'node:events';
import { init } from '../src/index.js';

const tenantCloudUuid = '01a24cb43a69766a8db8ab56e894d2be';
const otherCloudUuid = '01a24cb43a697fa7b445998034d5f84d';

async function setup(t, { managed = false, missing = false, readError = false, location = { latitude: 0, longitude: 0 } } = {}) {
    t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
    t.mock.method(console, 'log', () => {});
    const errors = [];
    t.mock.method(console, 'error', (...args) => errors.push(args));
    const instances = [{ name: 'small', vCPU: 2, memoryGb: 4, default: true }];
    const scopes = [];
    const scopedQuery = runtime => async type => {
        const scope = { type, cluster: runtime.clusterId, organizationId: runtime.organizationId };
        scopes.push(scope);
        if (scope.type === 'clouds') return { aws: { instances, regions: [
            { region: 'near-demand', lat: 0, lng: 1 }, { region: 'near-pop', lat: 0, lng: 11 }
        ] } };
        return {};
    };
    const config = {
        get: key => key === 'manager' ? { organizationId: 'platform', enabled: true } : undefined,
        query: scopedQuery({ organizationId: 'platform' }),
        init: runtime => ({ query: scopedQuery(runtime) })
    };
    const saved = { uuid: 'tenant-cluster-uuid', managedOrganization: 'tenant', host: 'tenant.test', startupScript: 'saved',
        clouds: [tenantCloudUuid], vertical: { enabled: true, min: { vCPU: 2, memoryGb: 4 },
            max: { vCPU: 8, memoryGb: 16 }, maxNodesPerTier: 2 } };
    const original = structuredClone(saved), requests = [], calls = [];
    const dispatch = async payload => { calls.push(payload); return { data: { id: 'i-first', server: { uuid: 'new-node' } } }; };
    const server = Object.assign(new EventEmitter(), {
        id: 'node', config, organizationId: managed ? 'tenant' : 'platform', host: managed ? 'tenant.test' : 'platform.test', isPrimary: true,
        ...(managed && { manager: { organizationId: 'platform', send: dispatch } }),
        workflow: { execute: dispatch }, api: { send() { assert.fail('Creation uses workflow dispatch'); } },
        db: { async execute(request) {
            requests.push(request);
            if (request.array === 'servers') return { object: [] };
            if (request.array === 'organizations') return { object: [{ uuid: 'tenant', location }] };
            if (request.array === 'apis') return { object: [
                { uuid: request.filter.query.$or?.[0]?.uuid || tenantCloudUuid, name: 'aws', provider: 'aws' }
            ] };
            assert.equal(request.array, 'clusters');
            assert.equal(request.filter.query.managedOrganization, 'tenant');
            return readError ? { error: ['unavailable'] } : { object: missing ? [] : [saved] };
        } }
    });
    const autoscaler = await init(server);
    return { server, autoscaler, saved, original, requests, calls, errors, scopes };
}

test('organizationPeers generates the first deployment from organization coordinates and target-cluster policies', async t => {
    const { server, saved, original, requests, calls, errors, scopes } = await setup(t);
    await server.listeners('organizationPeers')[0]({ organizationId: 'tenant', peers: [] });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].execute, 'workflow.createOrganizationServer');
    assert.deepEqual(calls[0].createOrganizationServer, { ...original, deployment: {
        cloud: tenantCloudUuid, region: 'near-demand', type: 'small', vCPU: 2, memoryGb: 4,
        location: { latitude: 0, longitude: 1 }
    } });
    assert.equal(requests.find(item => item.array === 'organizations').filter.query.uuid, 'tenant');
    assert.ok(scopes.some(scope => scope.cluster === 'tenant-cluster-uuid' && scope.organizationId === 'platform'));
    assert.deepEqual(saved, original);
    assert.deepEqual(errors, []);
});

for (const managed of [false, true]) {
    test(`coordinate launches use isolated target-cluster settings (managed: ${managed})`, async t => {
        const { autoscaler, saved, original, calls } = await setup(t, { managed });
        await Promise.all([
            autoscaler.scaleOut(saved, [], { latitude: 0, longitude: 0 }),
            autoscaler.scaleOut({ ...saved, uuid: 'second-cluster-uuid', clouds: [otherCloudUuid],
                vertical: { enabled: false } }, [], { latitude: 0, longitude: 30 })
        ]);
        assert.equal(calls[0].createOrganizationServer.deployment.cloud, tenantCloudUuid);
        assert.equal(calls[1].createOrganizationServer.deployment.cloud, otherCloudUuid);
        assert.equal(calls[1].createOrganizationServer.uuid, 'second-cluster-uuid');
        assert.notEqual(calls[0], calls[1]);
        assert.deepEqual(saved, original);
    });
}

test('nonempty peers and the local organization do not launch a first node', async t => {
    const { server, calls } = await setup(t);
    const handler = server.listeners('organizationPeers')[0];
    await handler({ organizationId: 'tenant', peers: [{ uuid: 'existing' }] });
    await handler({ organizationId: 'platform', peers: [] });
    assert.deepEqual(calls, []);
});
for (const options of [{ missing: true }, { readError: true }, { location: null },
    { location: { latitude: 91, longitude: 0 } }, { location: { latitude: 0, longitude: 181 } },
    { location: { latitude: 0, longitude: '0' } }]) {
    test(`unavailable cluster or invalid location does not dispatch: ${JSON.stringify(options)}`, async t => {
        const { server, calls } = await setup(t, options);
        await server.listeners('organizationPeers')[0]({ organizationId: 'tenant', peers: [] });
        assert.deepEqual(calls, []);
    });
}

test('managed tenants do not handle another organization’s peer activation', async t => {
    const { server } = await setup(t, { managed: true });
    assert.equal(server.listenerCount('organizationPeers'), 0);
});
