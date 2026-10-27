const API = process.env.REACT_APP_SERVER_URL ?? 'http://localhost:5002';

async function request(path, options = {}) {
    const res = await fetch(`${API}${path}`, {
        credentials: 'include',
        headers: { 'Content-Type': 'application/json', ...options.headers },
        ...options,
    });
    return res.json();
}

export const auth = {
    me: () => request('/api/auth/me'),
    register: (username, password) => request('/api/auth/register', { method: 'POST', body: JSON.stringify({ username, password }) }),
    login: (username, password) => request('/api/auth/login', { method: 'POST', body: JSON.stringify({ username, password }) }),
    logout: () => request('/api/auth/logout', { method: 'POST' }),
};

// How many public tables are open (the only room info a signed-out visitor gets).
export const rooms = {
    open: () => request('/api/rooms/open'),
};

export const decks = {
    list: () => request('/api/decks'),
    get: (id) => request(`/api/decks/${id}`),
    create: (deck) => request('/api/decks', { method: 'POST', body: JSON.stringify(deck) }),
    update: (id, deck) => request(`/api/decks/${id}`, { method: 'PUT', body: JSON.stringify(deck) }),
    delete: (id) => request(`/api/decks/${id}`, { method: 'DELETE' }),
    share: (id) => request(`/api/decks/${id}/share`),
    importShare: (code, customCardMode = 'copy') => request('/api/decks/share/import', { method: 'POST', body: JSON.stringify({ code, customCardMode }) }),
};

export const imports = {
    text: (text) => request('/api/import/text', { method: 'POST', body: JSON.stringify({ text }) }),
    moxfield: (url) => request('/api/import/moxfield', { method: 'POST', body: JSON.stringify({ url }) }),
};

export const scryfall = {
    search: (q, opts = {}) => request(`/api/scryfall/search?q=${encodeURIComponent(q)}${opts.include_extras ? '&include_extras=true' : ''}`),
    named: (name, fuzzy = false) => request(`/api/scryfall/named?${fuzzy ? 'fuzzy' : 'exact'}=${encodeURIComponent(name)}`),
    prints: (name) => request(`/api/scryfall/prints?name=${encodeURIComponent(name)}`),
};

export const draft = {
    sets: () => request('/api/draft/sets'),
};

export const customCards = {
    list: () => request('/api/custom-cards'),
    create: (card) => request('/api/custom-cards', { method: 'POST', body: JSON.stringify(card) }),
    update: (id, card) => request(`/api/custom-cards/${id}`, { method: 'PUT', body: JSON.stringify(card) }),
    delete: (id) => request(`/api/custom-cards/${id}`, { method: 'DELETE' }),
    share: (id) => request(`/api/custom-cards/${id}/share`),
    importShare: (code) => request('/api/custom-cards/share/import', { method: 'POST', body: JSON.stringify({ code }) }),
};

// Playmat images for the 3d table: raw image bytes in, a server path out.
export const mats = {
    upload: async (blob) => {
        const res = await fetch(`${API}/api/mats`, {
            method: 'POST', credentials: 'include', body: blob,
            headers: { 'Content-Type': blob.type || 'application/octet-stream' },
        });
        return res.json().catch(() => ({ error: `Upload failed (${res.status})` }));
    },
};

// Where a mat image actually loads from (uploaded mats are server paths).
export function matImageUrl(image) {
    return image && image.startsWith('/') ? `${API}${image}` : image;
}
