/********************************************************************************
 * Copyright (C) 2026 CoCreate and Contributors.
 *
 * This program is free software: you can redistribute it and/or modify
 * it under the terms of the GNU Affero General Public License as published
 * by the Free Software Foundation, either version 3 of the License, or
 * (at your option) any later version.
 *
 * This program is distributed in the hope that it will be useful,
 * but WITHOUT ANY WARRANTY; without even the implied warranty of
 * MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE. See the
 * GNU Affero General Public License for more details.
 *
 * You should have received a copy of the GNU Affero General Public License
 * along with this program. If not, see <https://www.gnu.org/licenses/>.
 *
 ********************************************************************************/

import { getValueFromObject } from '@cocreate/utils';

/**
 * Extracts cloud provider configurations from the provided autoscale config object
 * or clouds map/array. Handles both keyed object structures (e.g. { aws: {...}, gcp: {...} })
 * and standard arrays, flattening regions into standardized datacenter objects with
 * attached instance catalogs and endpoint definitions.
 * 
 * @param {Object|Array} [autoscaleConfigOrClouds] - Resolved autoscale config object or clouds map/array
 * @returns {Array<Object>} Standardized datacenter regions array with instances catalog
 */
export function loadCloudProviders(autoscaleConfigOrClouds = null) {
    try {
        let cloudDocs = [];

        if (Array.isArray(autoscaleConfigOrClouds)) {
            cloudDocs = autoscaleConfigOrClouds;
        } else if (autoscaleConfigOrClouds && typeof autoscaleConfigOrClouds === 'object') {
            const clouds = getValueFromObject(autoscaleConfigOrClouds, 'autoscaler.clouds') || 
                           autoscaleConfigOrClouds.clouds || 
                           autoscaleConfigOrClouds.cloud || 
                           autoscaleConfigOrClouds;

            if (Array.isArray(clouds)) {
                cloudDocs = clouds;
            } else if (clouds && typeof clouds === 'object') {
                // Handle keyed object map (e.g., { aws: {...}, gcp: {...} })
                cloudDocs = Object.entries(clouds).map(([provider, profile]) => ({
                    ...profile,
                    provider: profile.provider || provider
                }));
            }
        }

        const flattenedRegions = [];

        for (const cloudDoc of cloudDocs) {
            if (!cloudDoc || typeof cloudDoc !== 'object' || cloudDoc.enabled === false) continue;

            const providerKey = cloudDoc.provider || cloudDoc.name || 'unknown';
            const regions = cloudDoc.config?.regions || cloudDoc.regions;
            const instances = cloudDoc.config?.instances || cloudDoc.instances || [];
            const endpoints = cloudDoc.config?.endpoints || cloudDoc.endpoints || {};

            if (Array.isArray(regions)) {
                for (const reg of regions) {
                    if (reg && typeof reg.lat === 'number' && typeof reg.lng === 'number') {
                        flattenedRegions.push({
                            provider: providerKey,
                            region: reg.region,
                            datacenterName: reg.name || reg.datacenterName,
                            countryCode: reg.country || reg.countryCode,
                            city: reg.city,
                            province: reg.state || reg.province,
                            lat: reg.lat,
                            lng: reg.lng,
                            instances: Array.isArray(instances) ? instances : [],
                            endpoints: typeof endpoints === 'object' ? endpoints : {}
                        });
                    }
                }
            }
        }

        return flattenedRegions;
    } catch (err) {
        console.error("[@cocreate/autoscaler] Error processing cloud providers from autoscale config:", err.message);
        return [];
    }
}

/**
 * Calculates Great-Circle distance between two coordinates using Haversine formula (returns KM).
 * 
 * @param {number} latitude1 - Starting latitude
 * @param {number} longitude1 - Starting longitude
 * @param {number} latitude2 - Ending latitude
 * @param {number} longitude2 - Ending longitude
 * @returns {number} Distance in kilometers
 */
export function calculateHaversineDistance(latitude1, longitude1, latitude2, longitude2) {
    const R = 6371; // Earth's radius in kilometers
    const dLat = (latitude2 - latitude1) * Math.PI / 180;
    const dLon = (longitude2 - longitude1) * Math.PI / 180;
    const a = 
        Math.sin(dLat / 2) * Math.sin(dLat / 2) +
        Math.cos(latitude1 * Math.PI / 180) * Math.cos(latitude2 * Math.PI / 180) *
        Math.sin(dLon / 2) * Math.sin(dLon / 2);
    
    // Math.min safeguard prevents floating point NaN errors if a slightly exceeds 1.0
    const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - Math.min(1, a)));
    return R * c;
}

/**
 * Finds the nearest cloud datacenter region across active cloud providers
 * to a target latitude/longitude centroid, returning region metadata and instance catalog.
 * 
 * @param {number} targetLatitude - Target Latitude centroid
 * @param {number} targetLongitude - Target Longitude centroid
 * @param {Object} [options] - Optional filters and autoscaleConfig
 * @returns {Object|null} Recommended provider region metadata, distance in KM, and instances array
 */
export function findNearestCloudRegion(targetLatitude, targetLongitude, options = {}) {
    if (!Number.isFinite(targetLatitude) || Math.abs(targetLatitude) > 90 ||
        !Number.isFinite(targetLongitude) || Math.abs(targetLongitude) > 180) {
        return null;
    }

    let locations = options.cloudProviders || options.cloudProvidersList;
    if (!locations) {
        locations = loadCloudProviders(options.autoscaleConfig || options.clouds || options);
    }

    const allowedProviders = options.providers ? options.providers.map(p => String(p).toLowerCase()) : null;
    let nearestMatch = null;
    let minDistance = Infinity;

    for (const loc of locations) {
        if (allowedProviders && !allowedProviders.includes(loc.provider.toLowerCase())) {
            continue;
        }

        const distance = calculateHaversineDistance(targetLatitude, targetLongitude, loc.lat, loc.lng);
        if (distance < minDistance) {
            minDistance = distance;
            nearestMatch = {
                provider: loc.provider,
                providerType: loc.providerType || loc.provider,
                apiId: loc.apiId,
                region: loc.region,
                datacenterName: loc.datacenterName,
                countryCode: loc.countryCode,
                coordinates: {
                    latitude: loc.lat,
                    longitude: loc.lng,
                    ...(loc.countryCode && { countryCode: loc.countryCode }),
                    ...(loc.province && { region: loc.province }),
                    ...(loc.city && { city: loc.city })
                },
                distanceKm: Math.round(distance),
                instances: loc.instances || [],
                endpoints: loc.endpoints || {}
            };
        }
    }

    return nearestMatch;
}
