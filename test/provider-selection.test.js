import assert from 'node:assert/strict';
import test from 'node:test';
import { EventEmitter } from 'node:events';
import { init, resolveClusterConfig, determineDeployment } from '../src/index.js';

const instances = [{ name: 'small', vCPU: 2, memoryGb: 4, default: true }];
const catalogs = {
    clouds: {
        aws: { instances, regions: [{ region: 'aws-region', lat: 0, lng: 1 }] },
        gcp: { instances, regions: [{ region: 'gcp-region', lat: 0, lng: 11 }] }
    },
    dns: {
        bunny: [{ id: 'bunny-pop', latitude: 0, longitude: 10 }],
        cloudflare: [{ id: 'cf-pop', latitude: 0, longitude: 1 }],
        unconnected: [{ id: 'unconnected-pop', latitude: 0, longitude: 0 }]
    }
};
const apiIds = {
    aws: '01a24cb43a69766a8db8ab56e894d2be',
    gcp: '01a24cb43a697fa7b445998034d5f84d',
    disabledCloud: '01a24cb43a697c0d88ba6ef1f0949597',
    bunny: '01a24cb43a697ad2be309cd0ee1d4c16',
    cloudflare: '01a24cb43a6979bea72b15d3effe7dd5',
    disabledRoute: '01a24cb43a697cf4812287a33751fd48'
};
const apis = [
    { uuid: apiIds.aws, name: 'aws', provider: 'aws', type: 'cloud', enabled: true },
    { uuid: apiIds.gcp, name: 'gcp', provider: 'gcp', type: 'cloud', enabled: true },
    { uuid: apiIds.disabledCloud, provider: 'aws', type: 'cloud', enabled: false },
    { uuid: apiIds.bunny, provider: 'bunny', type: 'dns', enabled: true, apiKey: 'test-secret' },
    { uuid: apiIds.cloudflare, provider: 'cloudflare', type: 'dns', enabled: true },
    { uuid: apiIds.disabledRoute, provider: 'bunny', type: 'dns', enabled: false }
];
async function setup(t, { records = apis, apiError = false } = {}) {
    t.mock.timers.enable({ apis: ['setInterval'] });
    t.mock.method(console, 'log', () => {});
    const config = { get: () => undefined, init: () => config,
        query: async type => structuredClone(catalogs[type] || {}) };
    const requests = [];
    await init(Object.assign(new EventEmitter(), {
        organizationId: 'platform', host: 'platform.test', config,
        db: { async execute(request) {
            requests.push(request);
            if (apiError) return { error: ['unavailable'] };
            const query = request.filter.query;
            return { object: records.filter(api => api.type === query.type && api.enabled === true &&
                (!query.$or || query.$or.some(selector => selector.uuid === api.uuid))) };
        } }
    }));
    return requests;
}

for (const selection of [undefined, '', []]) {
    test(`empty cloud selections use all enabled connections: ${JSON.stringify(selection)}`, async t => {
        const requests = await setup(t);
        const cluster = { uuid: 'cluster', clouds: selection, dns: selection };
        const original = structuredClone(cluster);
        const resolved = await resolveClusterConfig(cluster);
        assert.deepEqual(resolved.allowedApis.map(api => api.uuid), [apiIds.aws, apiIds.gcp]);
        const target = await determineDeployment({ latitude: 0, longitude: 0 }, [], resolved);
        assert.equal(target.apiId, apiIds.aws);
        assert.equal(target.dns, undefined);
        assert.ok(requests.every(request => request.filter.query.type === 'cloud'));
        assert.ok(!JSON.stringify(target).includes('test-secret'));
        assert.deepEqual(cluster, original);
        for (const request of requests) {
            assert.equal(request.organizationId, 'platform');
            assert.equal(request.filter.query.enabled, true);
            assert.equal(request.filter.limit, 0);
            assert.equal(request.filter.query.$or, undefined);
        }
    });
}
for (const asString of [false, true]) {
    test(`nonempty selections restrict cloud connections (single string: ${asString})`, async t => {
        await setup(t);
        const resolved = await resolveClusterConfig({ uuid: 'cluster',
            clouds: asString ? apiIds.gcp : [apiIds.gcp], dns: asString ? apiIds.bunny : [apiIds.bunny] });
        const target = await determineDeployment({ latitude: 0, longitude: 0 }, [], resolved);
        assert.equal(target.apiId, apiIds.gcp);
        assert.equal(target.region, 'gcp-region');
    });
}
    for (const clouds of [['missing'], [apiIds.disabledCloud], [apiIds.cloudflare]]) {
    test(`an unusable cloud whitelist fails instead of broadening: ${clouds}`, async t => {
        await setup(t);
        const resolved = await resolveClusterConfig({ uuid: 'cluster', clouds });
        await assert.rejects(determineDeployment({ latitude: 0, longitude: 0 }, [], resolved), /enabled cloud APIs/);
    });
}

test('scale-out excludes every connection for the current provider', async t => {
    await setup(t);
    const resolved = await resolveClusterConfig({ uuid: 'cluster' });
    const target = await determineDeployment({ latitude: 0, longitude: 0 }, [], {
        ...resolved, excludedProvider: 'aws'
    });
    assert.equal(target.apiId, apiIds.gcp);
});

test('API read errors stop resolution rather than looking like an unrestricted empty list', async t => {
    await assert.rejects(setup(t, { apiError: true }), /Unable to read cluster/);
});
