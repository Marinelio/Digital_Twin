/**
 * Sensor health rendering (data-quality layer).
 *
 * The backend attaches sensors[key].health = { status, reason, since } to every
 * state and recorded sample. status is OK, NO_DATA, STUCK, IMPLAUSIBLE or STALE.
 * Policies carry degraded: [sensorKey...] when one of their inputs is unhealthy.
 *
 * This file only renders those backend decisions; it never judges data itself.
 * renderSensorHealth() runs at the end of renderFreshness() so fault text wins
 * over the normal "live / stale" freshness line.
 */

const HEALTH_VIEW = {
  climate: { card: 'card-climate', badge: 'badge-climate', fresh: 'fresh-climate' },
  air: { card: 'card-air', badge: 'badge-air', fresh: 'fresh-air' },
  vision: { card: 'card-camera', badge: 'badge-vision', fresh: 'fresh-vision' },
  occupancy: { card: 'card-occupancy', badge: 'badge-occupancy', fresh: 'fresh-occupancy' },
  energy: { card: 'card-energy', badge: 'badge-energy', fresh: 'fresh-energy' },
};

const FAULT_STATUSES = ['STUCK', 'IMPLAUSIBLE', 'STALE'];

function sensorFault(sensorKey) {
  const sensor = twinState.sensors[sensorKey] || {};
  const health = sensor.health;
  return health && FAULT_STATUSES.includes(health.status) ? health : null;
}

function renderSensorHealth() {
  for (const [key, view] of Object.entries(HEALTH_VIEW)) {
    const fault = sensorFault(key);
    const card = byId(view.card);
    if (card) card.classList.toggle('faulty', Boolean(fault));
    if (!fault) continue;

    setTag(view.badge, 'FAULT / ' + fault.status, 'danger');
    if (!twinState.replay.active) {
      const fresh = byId(view.fresh);
      if (fresh) {
        fresh.textContent = fault.status + ': ' + (fault.reason || 'unhealthy');
        fresh.classList.remove('online');
        fresh.classList.add('stale');
      }
    }
  }

  for (const [policyId, view] of Object.entries(POLICY_VIEW)) {
    const policy = twinState.policies[policyId] || {};
    const degraded = Array.isArray(policy.degraded) ? policy.degraded : [];
    const card = document.querySelector('[data-policy="' + policyId + '"]');
    if (card) card.classList.toggle('degraded', degraded.length > 0);
    if (degraded.length > 0 && policy.enabled !== false) {
      const label = byId(view.label);
      if (label) {
        label.textContent = 'DEGRADED: ' + degraded.join(' + ').toUpperCase();
        label.classList.add('off');
      }
    }
  }
}
