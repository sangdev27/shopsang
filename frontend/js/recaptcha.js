const RecaptchaManager = (() => {
    let configPromise = null;
    let grecaptchaPromise = null;

    async function getConfig() {
        if (!configPromise) {
            configPromise = api.get('/auth/recaptcha-config').then((response) => {
                const data = response?.data || {};
                return {
                    enabled: Boolean(data.enabled),
                    siteKey: String(data.siteKey || '').trim()
                };
            });
        }

        return configPromise;
    }

    function waitForGrecaptcha(timeoutMs = 15000) {
        if (window.grecaptcha && typeof window.grecaptcha.render === 'function') {
            return Promise.resolve(window.grecaptcha);
        }

        if (grecaptchaPromise) {
            return grecaptchaPromise;
        }

        grecaptchaPromise = new Promise((resolve, reject) => {
            const startedAt = Date.now();
            const timer = setInterval(() => {
                if (window.grecaptcha && typeof window.grecaptcha.render === 'function') {
                    clearInterval(timer);
                    resolve(window.grecaptcha);
                    return;
                }

                if (Date.now() - startedAt >= timeoutMs) {
                    clearInterval(timer);
                    grecaptchaPromise = null;
                    reject(new Error('Khong tai duoc reCAPTCHA. Vui long tai lai trang.'));
                }
            }, 100);
        });

        return grecaptchaPromise;
    }

    async function render(target) {
        const container = typeof target === 'string' ? document.getElementById(target) : target;
        if (!container) {
            throw new Error('Khong tim thay o hien thi reCAPTCHA.');
        }

        const config = await getConfig();
        if (!config.enabled || !config.siteKey) {
            container.classList.add('is-hidden');
            container.innerHTML = '';
            return {
                enabled: false,
                widgetId: null
            };
        }

        const grecaptcha = await waitForGrecaptcha();
        container.classList.remove('is-hidden');
        container.innerHTML = '';

        const widgetId = grecaptcha.render(container, {
            sitekey: config.siteKey
        });

        return {
            enabled: true,
            widgetId
        };
    }

    function getResponse(widgetId) {
        if (typeof widgetId !== 'number') {
            return '';
        }

        if (!window.grecaptcha || typeof window.grecaptcha.getResponse !== 'function') {
            return '';
        }

        return window.grecaptcha.getResponse(widgetId) || '';
    }

    function reset(widgetId) {
        if (typeof widgetId !== 'number') {
            return;
        }

        if (!window.grecaptcha || typeof window.grecaptcha.reset !== 'function') {
            return;
        }

        window.grecaptcha.reset(widgetId);
    }

    return {
        getConfig,
        getResponse,
        render,
        reset
    };
})();

window.RecaptchaManager = RecaptchaManager;
