const pageSize = 500;

function key(value) {
    return typeof value === 'string' ? value.trim().toUpperCase() : '';
}

function coordinates(location) {
    const { latitude, longitude } = location ?? {};
    return Number.isFinite(latitude) && Math.abs(latitude) <= 90 &&
        Number.isFinite(longitude) && Math.abs(longitude) <= 180;
}

export async function selectClientLocation(server, currentLocation, policy = {}) {
    const {
        minimumClients = 1,
        sheddingThreshold = 20,
        serverField = 'serverId',
        activeField = 'active',
        locationField = 'clientInfo'
    } = policy;
    if (!Number.isSafeInteger(minimumClients) || minimumClients < 1 ||
        !Number.isFinite(sheddingThreshold) || sheddingThreshold < 0 || sheddingThreshold > 100) {
        throw new Error('Invalid geographic placement quota.');
    }
    const locationPath = locationField ? locationField.split('.') : [];
    const country = key(currentLocation.countryCode);
    const region = key(currentLocation.region);
    const city = key(currentLocation.city);
    const buckets = { country: new Map(), region: new Map(), city: new Map() };
    const seen = new Set();

    for (let index = 0; ;) {
        const response = await server.db.execute({
            execute: 'db.object.read',
            array: 'clients',
            organizationId: server.organizationId,
            host: server.host,
            filter: {
                query: { [serverField]: server.id, [activeField]: true },
                sort: [{ key: 'uuid', direction: 'asc' }],
                limit: pageSize,
                index
            }
        });
        if (!Array.isArray(response?.object) || response.success === false ||
            (Array.isArray(response.error) ? response.error.length : response.error)) {
            throw new Error('Unable to read active clients for scale-out placement.');
        }
        for (const record of response.object) {
            const id = record.clientId ?? record.uuid ?? record._id;
            if (id == null || seen.has(String(id))) continue;
            seen.add(String(id));
            const location = locationPath.reduce((value, field) => value?.[field], record);
            const clientCountry = key(location?.countryCode);
            const clientRegion = key(location?.region);
            const clientCity = key(location?.city);
            if (!country || !clientCountry) continue;
            let level, name;
            if (clientCountry !== country) [level, name] = ['country', clientCountry];
            else if (region && clientRegion && clientRegion !== region) [level, name] = ['region', clientRegion];
            else if (region && clientRegion === region && city && clientCity && clientCity !== city) {
                [level, name] = ['city', clientCity];
            }
            if (!level) continue;
            const bucket = buckets[level].get(name) ?? { level, name, count: 0, countryCode: clientCountry };
            bucket.count++;
            if (!bucket.coordinates && coordinates(location)) {
                bucket.coordinates = { latitude: location.latitude, longitude: location.longitude };
            }
            buckets[level].set(name, bucket);
        }
        index += response.object.length;
        if (!response.object.length || index >= (response.filter?.count ?? Infinity) ||
            response.object.length < pageSize) break;
    }

    for (const groups of Object.values(buckets)) {
        const largest = [...groups.values()].sort((a, b) => b.count - a.count || a.name.localeCompare(b.name))[0];
        if (largest && largest.count >= minimumClients &&
            100 * largest.count >= sheddingThreshold * seen.size) return largest;
    }
    return null;
}
