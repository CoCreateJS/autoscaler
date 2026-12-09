import assert from 'node:assert/strict';
import test from 'node:test';
import { selectClientLocation } from '../src/clientPlacement.js';

test('active client placement checks country, province, then city', async () => {
    const current = { countryCode: 'CA', region: 'Ontario', city: 'Toronto' };
    const clients = [
        { clientId: 'country', clientInfo: { countryCode: 'US' } },
        { clientId: 'province', clientInfo: { countryCode: 'CA', region: 'Quebec' } },
        { clientId: 'city', clientInfo: { countryCode: 'CA', region: 'Ontario', city: 'Ottawa' } }
    ];
    const server = {
        id: 'server',
        db: { execute(request) {
            assert.equal(request.array, 'clients');
            assert.deepEqual(request.filter.query, { serverId: 'server', active: true });
            return { object: clients, filter: { count: clients.length } };
        } }
    };
    for (const level of ['country', 'region', 'city']) {
        assert.equal((await selectClientLocation(server, current)).level, level);
        clients.shift();
    }
    assert.equal(await selectClientLocation(server, current), null);
});
