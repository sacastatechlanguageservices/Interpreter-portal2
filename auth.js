export const createUser = async (email, password, additionalData) => {
    try {
        const response = await fetch(apiUrl('/api/register'), {
            method: 'POST',
            credentials: 'include',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ email, password, ...additionalData })
        });
        return await response.json();
    } catch (error) {
        console.error("Error creating user:", error);
        throw error;
    }
};

function withCookieAuth(options = {}) {
    const next = { ...options, credentials: 'include' };
    next.headers = { ...(options.headers || {}) };

    if ('Authorization' in next.headers) {
        delete next.headers.Authorization;
    }

    return next;
}

export const signInUser = async (email, password, additionalData = {}) => {
    try {
        const response = await fetch(apiUrl('/api/login'), {
            method: 'POST',
            credentials: 'include',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ email, password, ...additionalData })
        });
        return await response.json();
    } catch (error) {
        console.error("Error signing in:", error);
        throw error;
    }
};

export const signOutUser = async () => {
    try {
        await fetch(apiUrl('/api/logout'), {
            method: 'POST',
            credentials: 'include'
        });
    } finally {
        localStorage.removeItem('userId');
    }
};

export const observeAuthChanges = (callback) => {
    fetch(apiUrl('/api/auth/validate'), {
        credentials: 'include'
    })
        .then(async (res) => {
            if (!res.ok) throw new Error('Not authenticated');
            return res.json();
        })
        .then(user => callback(user))
        .catch(() => callback(null));
};