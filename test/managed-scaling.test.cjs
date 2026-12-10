const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const source = fs.readFileSync(require.resolve('../src/index.js'), 'utf8');
const serverIdentity = record => record?.uuid;
const serverQuery = uuid => ({ uuid });
const plain = value => JSON.parse(JSON.stringify(value));
function extract(name) {
    const start = source.indexOf(`export async function ${name}(`);
    return source.slice(start, source.indexOf('\n/**', start)).replace('export async function', 'async function');
}
async function setup(t, { managed = true, reject = false, networkFailures = 0, networkCode = 'ECONNRESET', networkName = 'Error', response = { data: { id: 'vm-2' } } } = {}) {
    const calls = [], order = [], inventoryWrites = [];
    const candidate = { uuid: 'server-1', clusterId: 'cluster-1', deployment: { cloud: 'cloud-id', dns: [], id: 'vm-1', region: 'region-1' } };
    const server = {
        isPrimary: true, id: 'server-1', organizationId: 'tenant', host: 'tenant.test', clusterId: 'cluster-1',
        db: { execute: async request => { order.push(request.execute); inventoryWrites.push(plain(request.object)); return { object: [request.object] }; } },
        state: {
            execute: async payload => {
                assert.equal(payload.execute, 'state.shutdown');
                order.push('shutdown');
                calls.push({ shutdown: plain(payload) });
            },
            shutdown: payload => { order.push('shutdown'); calls.push({ shutdown: plain(payload) }); }
        },
        workflow: { execute: async request => {
            assert.equal(managed, false);
            return dispatch(request);
        } }
    };
    async function dispatch(request) {
        order.push('send');
        calls.push(plain(request));
        if (reject) throw new Error('transport failed');
        if (networkFailures-- > 0) throw Object.assign(new Error('connection reset'), { code: networkCode, name: networkName });
        return response;
    }
    if (managed) server.manager = { organizationId: 'parent', send: dispatch };
    const context = vm.createContext({
        server, serverIdentity, clusterConfig: { uuid: 'cluster-1', clouds: ['cloud-id'], startupScript: 'prepared-script' }, organizationIdle: true,
        isAutoscalingEnabled: () => true,
        autoscaleConfig: {
            name: 'cluster', storage: 'storage-id', startupScript: 'prepared-script', binaryUrl: 'https://example.test/runtime',
            endpoint: { create: 'create-instance', delete: 'delete-instance' },
            clouds: { aws: { method: { create: 'post', delete: 'post' } } },
            scaleIn: { minClusterSize: 0, drainWaitSeconds: 1 }
        },
        getValueFromObject: (object, path) => path.split('.').reduce((value, key) => value?.[key], object),
        uuid: () => 'suffix', ObjectId: () => ({ toString: () => 'server-2' }),
        determineScaleOutTarget: async () => ({ provider: 'parent-cloud', providerType: 'aws', region: 'region-1', type: 'small', dns: [], apiId: 'cloud-id' }),
        determineScaleInTarget: async () => ({ candidateServer: candidate }),
        allowedApis: [{ _id: 'cloud-id', name: 'parent-cloud', provider: 'aws' }],
        getClusterDetails: async () => ({ totalCount: 1, servers: [candidate], removingServers: [] }),
        checkScaleInCapacity: () => { order.push('capacity'); return { ok: true }; },
        setPrimaryStatus: async (id, status) => order.push(status),
        sendDrain: async (id, value) => order.push(`drain:${value}`),
        setTimeout: callback => callback(), console: { log() {}, error() {} }
    });
    vm.runInContext(`${extract('runWorkflow')}\n${extract('scaleOut')}\n${extract('scaleIn')}`, context);
    return { context, server, calls, order, inventoryWrites };
}
for (const action of ['scaleOut', 'scaleIn']) {
    test(`managed ${action} delegates the prepared envelope to Manager`, async t => {
        const { context, calls, order, inventoryWrites } = await setup(t);
        const result = await context[action](action === 'scaleOut' ? [] : undefined);
        assert.deepEqual(plain(result), { data: { id: 'vm-2' } });
        assert.equal(calls.length, action === 'scaleIn' ? 2 : 1);
        const inner = calls[0];
        const name = action === 'scaleOut' ? 'createOrganizationServer' : 'deleteOrganizationServer';
        assert.equal(inner.execute, `workflow.${name}`);
        assert.equal(inner.organizationId, 'tenant');
        assert.equal(inner.managedOrganization, 'tenant');
        assert.equal(inner[name].uuid, 'cluster-1');
        if (action === 'scaleIn') {
            assert.equal(inner[name].deployment.serverId, 'server-1');
            assert.equal(inner[name].deployment.id, 'vm-1');
            assert.ok(order.indexOf('drain:true') < order.indexOf('send'));
            assert.equal(order.filter(item => item === 'capacity').length, 2);
            assert.ok(order.indexOf('terminating') < order.indexOf('send'));
        assert.deepEqual(order.slice(-2), ['send', 'shutdown']);
            assert.equal(order.includes('db.object.delete'), false);
        } else {
            assert.deepEqual(inventoryWrites, []);
            assert.equal(inner[name].deployment.type, 'small');
        }
    });
    test(`unmanaged ${action} uses local workflow dispatch`, async t => {
        const { context, calls, order } = await setup(t, { managed: false });
        await context[action](action === 'scaleOut' ? [] : undefined);
        assert.equal(calls[0].execute, action === 'scaleOut' ? 'workflow.createOrganizationServer' : 'workflow.deleteOrganizationServer');
        assert.equal(calls[0].organizationId, 'tenant');
        if (action === 'scaleIn') {
            assert.ok(order.indexOf('terminating') < order.indexOf('send'));
            assert.deepEqual(order.slice(-2), ['send', 'shutdown']);
            assert.equal(order.includes('db.object.delete'), false);
        }
    });
}
test('failed managed scale-in records failure before shutting down the target', async t => {
    const { context, order } = await setup(t, { reject: true });
    await assert.rejects(context.scaleIn(), /transport failed/);
    assert.equal(order.includes('drain:false'), false);
    assert.deepEqual(order.slice(-2), ['failed', 'shutdown']);
});
test('failed managed scale-out leaves inventory ownership in the workflow', async t => {
    const { context, order } = await setup(t, { reject: true });
    await assert.rejects(context.scaleOut([]), /transport failed/);
    assert.equal(order.includes('db.object.update'), false);
});
test('scale-out rejects malformed or failed workflow responses', async t => {
    for (const response of [null, { success: false, data: {} }, { error: ['failed'], data: {} }]) {
        const { context } = await setup(t, { response });
        await assert.rejects(context.scaleOut([]), /manager|provisioning/i);
    }
});

test('AutoScaler writes removal status to primary.status without replacing the primary object', async () => {
    const writes = [];
    const server = { organizationId: 'tenant', host: 'tenant.test', clusterId: 'cluster-1', db: { execute: async request => {
        writes.push(plain(request));
        return { object: [request.object] };
    } } };
    const start = source.indexOf('async function setPrimaryStatus(');
    const end = source.indexOf('\nasync function sendDrain(', start);
    const context = vm.createContext({ server, serverQuery });
    vm.runInContext(source.slice(start, end), context);
    await context.setPrimaryStatus('server-1', 'terminating');
    assert.deepEqual(writes, [{ execute: 'db.object.update', array: 'servers', filter: { query: { uuid: 'server-1' }, limit: 1 }, object: {
        'primary.status': 'terminating'
    }, organizationId: 'tenant', host: 'tenant.test' }]);
});

test('cluster snapshots include draining and terminating primaries for removal coordination', async () => {
    const reads = [];
    const server = { id: 'server-1', clusterId: 'cluster-1', organizationId: 'tenant', host: 'tenant.test', db: {
        execute: async request => { reads.push(plain(request)); return { object: [] }; }
    } };
    const start = source.indexOf('async function getClusterDetails(');
    const end = source.indexOf('\n/**', start);
    const context = vm.createContext({ server, serverQuery });
    vm.runInContext(source.slice(start, end), context);
    await context.getClusterDetails();
    assert.deepEqual(reads[0].filter.query, {
        'primary.status': { $in: ['running', 'draining', 'terminating'] }, clusterId: 'cluster-1'
    });
});

for (const managed of [true, false]) {
    test(`termination retries a network error before shutdown (managed=${managed})`, async t => {
        const { context, calls, order } = await setup(t, { managed, networkFailures: 1 });
        await context.scaleIn();
        assert.equal(calls.filter(call => !call.shutdown).length, 2);
        assert.ok(order.indexOf('terminating') < order.indexOf('send'));
        assert.deepEqual(order.slice(-2), ['send', 'shutdown']);
        assert.deepEqual(calls.at(-1).shutdown, {
            execute: 'state.shutdown', server: 'server-1', primary: true, organizationId: 'tenant'
        });
    });
    test(`exhausted termination retries mark failed then shutdown (managed=${managed})`, async t => {
        const { context, calls, order } = await setup(t, { managed, networkFailures: 2 });
        await assert.rejects(context.scaleIn(), /connection reset/);
        assert.equal(calls.filter(call => !call.shutdown).length, 2);
        assert.deepEqual(order.slice(-2), ['failed', 'shutdown']);
    });
    test(`provider failure is not retried (managed=${managed})`, async t => {
        const { context, calls, order } = await setup(t, { managed, response: { success: false } });
        await assert.rejects(context.scaleIn());
        assert.equal(calls.filter(call => !call.shutdown).length, 1);
        assert.deepEqual(order.slice(-2), ['failed', 'shutdown']);
    });
}
test('cancelled capacity observation restores service without terminating or shutting down', async t => {
    const { context, calls, order } = await setup(t);
    let observations = 0;
    context.checkScaleInCapacity = () => ++observations === 1 ? { ok: true } : { ok: false, reason: 'Capacity changed.' };
    await assert.rejects(context.scaleIn(), /Capacity changed/);
    assert.deepEqual(calls, []);
    assert.deepEqual(order.slice(-2), ['drain:false', 'running']);
});

test('terminal primary status is mirrored before shutdown can proceed', async () => {
    const order = [];
    const server = { organizationId: 'tenant', host: 'tenant.test', clusterId: 'cluster-1', db: { execute: async request => {
        order.push(['local', plain(request)]);
        return { object: [request.object] };
    } }, manager: { organizationId: 'parent', send: async request => order.push(['manager', plain(request)]) } };
    const start = source.indexOf('async function setPrimaryStatus(');
    const end = source.indexOf('\nasync function sendDrain(', start);
    const context = vm.createContext({ server, serverQuery, console });
    vm.runInContext(source.slice(start, end), context);
    await context.setPrimaryStatus('target-server', 'failed');
    assert.deepEqual(order.map(item => item[0]), ['local', 'manager']);
    assert.deepEqual(order[1][1], { ...order[0][1], object: { ...order[0][1].object, clusterId: server.clusterId } });
    assert.equal(order[1][1].object['primary.status'], 'failed');
});
test('failure to commit terminating prevents the provider request and shutdown', async t => {
    const { context, order } = await setup(t);
    context.setPrimaryStatus = async (id, status) => {
        order.push(status);
        if (status === 'terminating') throw new Error('Inventory unavailable.');
    };
    await assert.rejects(context.scaleIn(), /Inventory unavailable/);
    assert.equal(order.includes('shutdown'), false);
    assert.equal(order.includes('send'), false);
});

for (const [managed, networkName] of [[false, 'AbortError'], [true, 'TimeoutError']]) {
    test(`termination retries ${networkName} reported by workflow dispatch`, async t => {
        const { context, calls, order } = await setup(t, { managed, networkFailures: 1, networkCode: null, networkName });
        await context.scaleIn();
        assert.equal(calls.filter(call => !call.shutdown).length, 2);
        assert.ok(order.indexOf('terminating') < order.indexOf('send'));
        assert.deepEqual(order.slice(-2), ['send', 'shutdown']);
    });
}

test('low utilization cannot remove the last node without an organization-idle signal', async t => {
    const { context, calls } = await setup(t);
    context.organizationIdle = false;
    assert.equal(await context.scaleIn(), null);
    assert.deepEqual(calls, []);
});

test('idle selection targets the current node while ordinary scale-in retains the configured strategy', async () => {
    const records = [
        { uuid: 'older-peer', created: '2025-01-01' },
        { uuid: 'local-node', created: '2026-01-01' }
    ];
    let reads = 0;
    const context = vm.createContext({
        serverIdentity, server: { id: 'local-node', clusterId: 'cluster' },
        autoscaleConfig: { scaleIn: { minClusterSize: 0, decommissionStrategy: 'oldest' } },
        organizationIdle: true,
        isAutoscalingEnabled: () => true,
        getValueFromObject: (object, path) => path.split('.').reduce((value, key) => value?.[key], object),
        getClusterDetails: async () => { reads++; return { servers: records, removingServers: [] }; },
        console: { log() {} }
    });
    vm.runInContext(extract('determineScaleInTarget'), context);
    assert.equal((await context.determineScaleInTarget({ strategy: 'local' })).candidateServer.uuid, 'local-node');
    assert.equal(reads, 1);
    assert.equal((await context.determineScaleInTarget()).candidateServer.uuid, 'older-peer');
});
