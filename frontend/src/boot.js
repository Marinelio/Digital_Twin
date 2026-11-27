/**
 * Boot sequence. Loaded last so every UI module exists before the gateway starts.
 */
window.addEventListener('DOMContentLoaded', () => {
  setupUserControls();
  updateClock();
  setInterval(updateLiveIndicators, 1000);

  // If the WebSocket drops, poll the recorder API so replay remains usable.
  setInterval(() => {
    if (!twinState.connected) fetchRecording();
  }, 12000);

  try {
    initThreeScene();
  } catch (err) {
    console.error('[3D] Initialization failed:', err);
    const fallback = byId('webgl-fallback');
    if (fallback) fallback.classList.remove('hidden');
    addToast('3D view unavailable; panels remain live.', 'error');
  }

  fetchRecording();
  connectWebSocket();
});
