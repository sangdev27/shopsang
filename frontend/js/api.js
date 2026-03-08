// ============================================
// API CLIENT
// File: frontend/js/api.js
// ============================================

const API_BASE_URL = window.location.hostname === 'localhost'
    ? 'http://localhost:3000/api'
    : '/api';

class APIClient {
    constructor(baseURL) {
        this.baseURL = baseURL;
        this.blockedIpPath = '/blocked-ip.html';
    }

    getHeaders() {
        const headers = {
            'Content-Type': 'application/json'
        };
        
        const token = localStorage.getItem('token');
        if (token) {
            headers['Authorization'] = `Bearer ${token}`;
        }
        
        return headers;
    }

    async getAuthIpHeaders(endpoint) {
        if (!String(endpoint || '').startsWith('/auth/')) {
            return {};
        }

        if (!window.PublicIpManager || typeof window.PublicIpManager.getPublicIp !== 'function') {
            return {};
        }

        try {
            const publicIp = await window.PublicIpManager.getPublicIp();
            if (!publicIp) {
                return {};
            }

            return {
                'X-Client-Public-IP': publicIp
            };
        } catch (_) {
            return {};
        }
    }

    isBlockedIpResponse(response) {
        if (!response?.url) {
            return false;
        }

        try {
            const responseUrl = new URL(response.url, window.location.origin);
            return responseUrl.pathname === this.blockedIpPath;
        } catch (_) {
            return false;
        }
    }

    redirectToBlockedIp(response) {
        const responseUrl = new URL(response.url, window.location.origin);
        const target = `${responseUrl.pathname}${responseUrl.search}${responseUrl.hash}`;
        window.location.replace(target);
    }

    async request(endpoint, options = {}) {
        const url = this.baseURL + endpoint;
        const authIpHeaders = await this.getAuthIpHeaders(endpoint);
        const config = {
            ...options,
            credentials: 'include',
            headers: {
                ...this.getHeaders(),
                ...authIpHeaders,
                ...options.headers
            }
        };

        try {
            const response = await fetch(url, config);
            if (this.isBlockedIpResponse(response)) {
                this.redirectToBlockedIp(response);
                throw new Error('IP cua ban dang bi khoa tam thoi');
            }

            const contentType = response.headers.get('content-type') || '';
            const data = contentType.includes('application/json')
                ? await response.json()
                : null;

            if (!response.ok) {
                throw new Error(data?.message || 'Request failed');
            }

            return data;
        } catch (error) {
            console.error('API Error:', error);
            throw error;
        }
    }

    async get(endpoint, params = {}) {
        const queryString = new URLSearchParams(params).toString();
        const url = queryString ? `${endpoint}?${queryString}` : endpoint;
        return this.request(url, { method: 'GET' });
    }

    async post(endpoint, body) {
        return this.request(endpoint, {
            method: 'POST',
            body: JSON.stringify(body)
        });
    }

    async put(endpoint, body) {
        return this.request(endpoint, {
            method: 'PUT',
            body: JSON.stringify(body)
        });
    }

    async delete(endpoint) {
        return this.request(endpoint, { method: 'DELETE' });
    }

    async upload(endpoint, formData) {
        const token = localStorage.getItem('token');
        const headers = {};
        
        if (token) {
            headers['Authorization'] = `Bearer ${token}`;
        }

        const response = await fetch(this.baseURL + endpoint, {
            method: 'POST',
            headers,
            body: formData,
            credentials: 'include'
        });

        if (this.isBlockedIpResponse(response)) {
            this.redirectToBlockedIp(response);
            throw new Error('IP cua ban dang bi khoa tam thoi');
        }

        return response.json();
    }

    uploadWithProgress(endpoint, formData, onProgress) {
        const token = localStorage.getItem('token');
        return new Promise((resolve, reject) => {
            const xhr = new XMLHttpRequest();
            xhr.open('POST', this.baseURL + endpoint, true);
            xhr.withCredentials = true;
            if (token) {
                xhr.setRequestHeader('Authorization', `Bearer ${token}`);
            }

            xhr.upload.addEventListener('progress', (event) => {
                if (!event.lengthComputable) return;
                const percent = Math.round((event.loaded / event.total) * 100);
                if (typeof onProgress === 'function') {
                    onProgress(percent);
                }
            });

            xhr.onload = () => {
                try {
                    const responseURL = xhr.responseURL ? new URL(xhr.responseURL, window.location.origin) : null;
                    if (responseURL && responseURL.pathname === this.blockedIpPath) {
                        window.location.replace(`${responseURL.pathname}${responseURL.search}${responseURL.hash}`);
                        reject(new Error('IP cua ban dang bi khoa tam thoi'));
                        return;
                    }

                    const data = JSON.parse(xhr.responseText || '{}');
                    if (xhr.status >= 200 && xhr.status < 300) {
                        resolve(data);
                    } else {
                        reject(new Error(data.message || 'Upload failed'));
                    }
                } catch (error) {
                    reject(error);
                }
            };

            xhr.onerror = () => {
                reject(new Error('Upload failed'));
            };

            xhr.send(formData);
        });
    }
}

const api = new APIClient(API_BASE_URL);

