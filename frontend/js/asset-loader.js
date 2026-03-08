// ============================================
// PROTECTED ASSET LOADER
// Loads HTML/CSS via encoded backend payloads
// ============================================

(function bootstrapProtectedAssets() {
    const DEFAULT_STYLE_PATHS = ['/css/main.css', '/css/components.css'];
    const BLOCKED_IP_PATH = '/blocked-ip.html';
    const REQUEST_HEADERS = {
        'X-Requested-With': 'XMLHttpRequest'
    };
    let bootstrapPromise = null;
    let stylesPromise = null;

    document.documentElement.classList.add('protected-assets-loading');

    function getKeyBytes(assetKey) {
        return new TextEncoder().encode(String(assetKey || ''));
    }

    function decodePayload(payload = '', assetKey = '') {
        const source = Uint8Array.from(atob(String(payload || '')), char => char.charCodeAt(0));
        const key = getKeyBytes(assetKey);
        const decoded = new Uint8Array(source.length);

        for (let index = 0; index < source.length; index += 1) {
            decoded[index] = source[index] ^ key[index % key.length];
        }

        return new TextDecoder().decode(decoded);
    }

    function isBlockedResponse(response) {
        if (!response?.url) {
            return false;
        }

        try {
            const responseUrl = new URL(response.url, window.location.origin);
            return responseUrl.pathname === BLOCKED_IP_PATH;
        } catch (_) {
            return false;
        }
    }

    function redirectBlockedResponse(response) {
        const responseUrl = new URL(response.url, window.location.origin);
        window.location.replace(`${responseUrl.pathname}${responseUrl.search}${responseUrl.hash}`);
    }

    async function fetchBootstrap(forceRefresh = false) {
        if (forceRefresh) {
            bootstrapPromise = null;
        }

        if (!bootstrapPromise) {
            bootstrapPromise = (async () => {
                const response = await fetch('/api/assets/bootstrap', {
                    credentials: 'include',
                    headers: REQUEST_HEADERS
                });

                if (isBlockedResponse(response)) {
                    redirectBlockedResponse(response);
                    throw new Error('IP cua ban dang bi khoa tam thoi');
                }

                const data = await response.json();
                if (!response.ok || !data.success || !data.data?.assetKey) {
                    throw new Error(data.message || 'Khong the lay khoa asset tu backend');
                }

                return data.data;
            })();
        }

        return bootstrapPromise;
    }

    async function fetchAssetMeta(assetPath, hasRetried = false) {
        await fetchBootstrap();

        const response = await fetch(`/api/assets/text?path=${encodeURIComponent(assetPath)}`, {
            credentials: 'include',
            headers: REQUEST_HEADERS
        });

        if (isBlockedResponse(response)) {
            redirectBlockedResponse(response);
            throw new Error('IP cua ban dang bi khoa tam thoi');
        }

        if (response.status === 403 && !hasRetried) {
            await fetchBootstrap(true);
            return fetchAssetMeta(assetPath, true);
        }

        const data = await response.json();
        if (!response.ok || !data.success) {
            throw new Error(data.message || `Khong the tai asset: ${assetPath}`);
        }

        return data.data;
    }

    async function fetchTextAsset(assetPath) {
        const asset = await fetchAssetMeta(assetPath);
        const bootstrap = await fetchBootstrap();
        return decodePayload(asset.payload, bootstrap.assetKey);
    }

    function ensureStyleTag(assetPath) {
        const selector = `style[data-protected-asset="${assetPath}"]`;
        let styleTag = document.querySelector(selector);
        if (!styleTag) {
            styleTag = document.createElement('style');
            styleTag.setAttribute('data-protected-asset', assetPath);
            document.head.appendChild(styleTag);
        }
        return styleTag;
    }

    async function loadStyles(stylePaths = DEFAULT_STYLE_PATHS) {
        if (!stylesPromise) {
            stylesPromise = (async () => {
                const cssList = await Promise.all(stylePaths.map(fetchTextAsset));
                cssList.forEach((cssText, index) => {
                    ensureStyleTag(stylePaths[index]).textContent = cssText;
                });
                document.documentElement.classList.remove('protected-assets-loading');
                document.documentElement.classList.add('protected-assets-ready');
            })().catch((error) => {
                document.documentElement.classList.remove('protected-assets-loading');
                throw error;
            });
        }

        return stylesPromise;
    }

    window.ProtectedAssets = {
        fetchBootstrap,
        fetchTextAsset,
        loadStyles
    };

    void loadStyles().catch((error) => {
        console.error('Protected asset loader error:', error);
    });
})();
