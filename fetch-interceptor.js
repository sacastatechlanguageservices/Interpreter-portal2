const originalFetch = window.fetch.bind(window);

window.fetch = async (url, options = {}) => {
    let requestUrl = url;

    if (typeof url === 'string' && url.startsWith('/')) {
        requestUrl = apiUrl(url);
    }

    const newOptions = { ...options };
    newOptions.headers = { ...(options.headers || {}) };

    if (!('credentials' in newOptions)) {
        newOptions.credentials = 'include';
    }

    try {
        const response = await originalFetch(requestUrl, newOptions);

        const requestPath = typeof url === 'string' ? url : String(requestUrl || '');
        const requestPathLower = String(requestPath || '').toLowerCase();

        const isLoginRequest = requestPathLower.includes('/api/login');
        const isValidateRequest = requestPathLower.includes('/api/auth/validate');
        const isLogoutRequest = requestPathLower.includes('/api/logout');
        const isLiveCallRequest =
            requestPathLower.includes('/api/calls/') ||
            requestPathLower.includes('/api/calls/ringing');

        // Only redirect for true unauthenticated cases
        if (response.status === 401 && !isLoginRequest && !isLogoutRequest) {
            if (isLiveCallRequest) {
                console.warn('Live call request returned 401; keeping session UI stable.');
                return response;
            }

            if (isValidateRequest) {
                return response;
            }

            sessionStorage.removeItem('userId');
            sessionStorage.removeItem('userRole');
            window.location.href = 'login.html';
            return new Promise(() => {});
        }

        // Do NOT redirect on 403.
        // 403 usually means "authenticated but not allowed".
        if (response.status === 403) {
            console.warn(`Forbidden request: ${requestPath}`);
            return response;
        }

        return response;
    } catch (error) {
        console.error('Fetch error:', error);
        throw error;
    }
};