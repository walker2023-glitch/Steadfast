// Steadfast CloudStore — talks to the Path A API when /api/health is available.
// The rest of the app keeps using localStorage through Store when this client
// reports that the API is not configured.

(() => {
  const listeners = [];

  async function request(path, options = {}) {
    const res = await fetch(path, {
      credentials: 'include',
      headers: {
        Accept: 'application/json',
        ...(options.body ? { 'Content-Type': 'application/json' } : {}),
        ...(options.headers || {}),
      },
      ...options,
    });
    let body = null;
    const text = await res.text();
    if (text) {
      try {
        body = JSON.parse(text);
      } catch {
        body = { error: text };
      }
    }
    if (!res.ok) {
      const err = new Error((body && body.error) || `Request failed (${res.status})`);
      err.status = res.status;
      err.body = body;
      throw err;
    }
    return body;
  }

  const CloudStore = {
    available: false,

    async probe() {
      try {
        const res = await fetch('/api/health', { credentials: 'include' });
        this.available = res.ok;
      } catch {
        this.available = false;
      }
      return this.available;
    },

    me() {
      return request('/api/me');
    },

    signup(payload) {
      return request('/api/auth/signup', {
        method: 'POST',
        body: JSON.stringify(payload),
      });
    },

    signin(payload) {
      return request('/api/auth/signin', {
        method: 'POST',
        body: JSON.stringify(payload),
      });
    },

    signout() {
      return request('/api/auth/signout', { method: 'POST', body: '{}' });
    },

    loadWorkspace() {
      return request('/api/workspace');
    },

    saveWorkspace(workspace) {
      return request('/api/workspace', {
        method: 'PUT',
        body: JSON.stringify(workspace),
      });
    },

    importLocal(workspace) {
      return request('/api/import/local', {
        method: 'POST',
        body: JSON.stringify(workspace),
      });
    },

    createHousehold(name) {
      return request('/api/households', {
        method: 'POST',
        body: JSON.stringify({ name }),
      });
    },

    createInvite(householdId) {
      return request(`/api/households/${householdId}/invites`, {
        method: 'POST',
        body: '{}',
      });
    },

    acceptInvite(code) {
      return request('/api/invites/accept', {
        method: 'POST',
        body: JSON.stringify({ code }),
      });
    },

    onChange(fn) {
      listeners.push(fn);
    },
  };

  window.SteadfastCloud = CloudStore;
})();
