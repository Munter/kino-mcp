/* global SimpleWebAuthnBrowser */
(() => {
  const req = new URLSearchParams(location.search).get('req');
  const $ = (id) => document.getElementById(id);
  const status = (msg, isError = false) => {
    $('status').textContent = msg;
    $('status').className = isError ? 'error' : '';
  };

  async function api(path, body) {
    const res = await fetch(`/passkey/${path}`, {
      method: body ? 'POST' : 'GET',
      headers: body ? { 'content-type': 'application/json' } : {},
      body: body ? JSON.stringify(body) : undefined,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
    return data;
  }

  async function run(mode) {
    const buttons = document.querySelectorAll('button');
    buttons.forEach((b) => (b.disabled = true));
    try {
      status(mode === 'register' ? 'Creating your passkey…' : 'Waiting for your passkey…');
      const optionsJSON = await api('options', { req, mode });
      const response =
        mode === 'register'
          ? await SimpleWebAuthnBrowser.startRegistration({ optionsJSON })
          : await SimpleWebAuthnBrowser.startAuthentication({ optionsJSON });
      const { redirect } = await api('verify', { req, mode, response });
      status('Done. Returning to your app…');
      location.assign(redirect);
    } catch (err) {
      const cancelled = err && (err.name === 'NotAllowedError' || err.name === 'AbortError');
      status(cancelled ? 'Cancelled. Choose an option to try again.' : err.message, !cancelled);
      buttons.forEach((b) => (b.disabled = false));
    }
  }

  async function init() {
    if (!req) {
      $('who').textContent = 'Open this page from your app’s connect flow.';
      return;
    }
    if (!SimpleWebAuthnBrowser.browserSupportsWebAuthn()) {
      $('who').textContent = 'This browser does not support passkeys.';
      return;
    }
    try {
      const { clientName, redirectHost } = await api(`request?req=${encodeURIComponent(req)}`);
      $('who').textContent = '';
      const strong = document.createElement('strong');
      strong.textContent = clientName;
      $('who').append(strong, ` wants access to your kino profile. You will be returned to ${redirectHost}.`);
      $('actions').hidden = false;
      $('signin').addEventListener('click', () => run('signin'));
      $('register').addEventListener('click', () => run('register'));
    } catch (err) {
      $('who').textContent = err.message;
    }
  }

  init();
})();
