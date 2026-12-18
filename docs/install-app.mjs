const installButton = document.getElementById('b-install');
const standalone = matchMedia('(display-mode: standalone)');
let installationRequest = null;

window.addEventListener('beforeinstallprompt', (event) => {
  if (standalone.matches || navigator.standalone === true) return;
  event.preventDefault();
  installationRequest = event;
  installButton.hidden = false;
});

installButton.addEventListener('click', async () => {
  const request = installationRequest;
  if (!request) return;
  installationRequest = null;
  installButton.disabled = true;
  try {
    await request.prompt();
  } catch {
    // The browser may withdraw an offer before the button is pressed.
  } finally {
    installButton.disabled = false;
    installButton.hidden = !installationRequest;
  }
});

window.addEventListener('appinstalled', () => {
  installationRequest = null;
  installButton.hidden = true;
});
