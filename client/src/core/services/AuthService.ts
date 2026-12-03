import { apiService } from './api.service';
import { useAppStore } from './store';
import type { AuthUser } from './store/slices/authSlice';

export interface OnboardingPayload {
    username: string;
    jobRole: string;
    phoneNumber?: string | null;
    address?: string | null;
}

export interface AuthResponse {
    access_token?: string;
    accessTokenExpiresAt?: number;
    user?: AuthUser;
    unverified?: boolean;
    email?: string;
    message?: string;
}

let startupRefresh: { token: string | null; userKey: string | null; request: Promise<AuthResponse> } | undefined;

export class AuthService {
    static async login(email: string, password: string): Promise<AuthResponse> {
        return await apiService.post<AuthResponse>('/auth/login', { email, password }, {}, false);
    }

    static async exchangeOauthCode(code: string): Promise<AuthResponse> {
        return await apiService.post<AuthResponse>('/auth/exchange-oauth-code', { code }, {}, false);
    }

    static async refreshSession({ optionalSession = false }: { optionalSession?: boolean } = {}): Promise<AuthResponse> {
        const { accessToken: token, user } = useAppStore.getState();
        const userKey = user?.id || user?.email || null;
        // StrictMode can start bootstrap twice while the same cookie is being rotated.
        if (startupRefresh && startupRefresh.token === token && startupRefresh.userKey === userKey) {
            return startupRefresh.request;
        }

        const body = optionalSession ? { optionalSession } : {};
        const request = apiService.post<AuthResponse>('/auth/refresh', body, {}, false).finally(() => {
            if (startupRefresh?.request === request) startupRefresh = undefined;
        });
        startupRefresh = { token, userKey, request };
        return request;
    }

    static async logout(): Promise<{ message: string }> {
        return await apiService.post<{ message: string }>('/auth/logout', {}, {}, false);
    }

    static async logoutAndRedirect(
        redirectTo = '/login',
        options: { preserveWorkspace?: boolean; remoteLogout?: boolean } = {},
    ): Promise<void> {
        apiService.beginLogout();
        try {
            if (options.remoteLogout !== false) {
                await AuthService.logout();
            }
        } catch {
            // Best effort. We still clear local auth state below.
        } finally {
            useAppStore.getState().logout({ preserveWorkspace: options.preserveWorkspace ?? false });
            window.location.replace(redirectTo);
            setTimeout(() => {
                apiService.endLogout();
            }, 1000);
        }
    }

    static async register(name: string, email: string, password: string, acceptedLegal: boolean): Promise<AuthResponse> {
        return await apiService.post<AuthResponse>('/auth/register', { name, email, password, acceptedLegal }, {}, false);
    }

    static async verifyEmail(email: string, otp: string): Promise<AuthResponse> {
        return await apiService.post<AuthResponse>('/auth/verify-email', { email, otp }, {}, false);
    }

    static async resendVerification(email: string): Promise<{ message: string }> {
        return await apiService.post<{ message: string }>('/auth/resend-verification', { email }, {}, false);
    }

    static async forgotPassword(email: string): Promise<{ message: string }> {
        return await apiService.post<{ message: string }>('/auth/forgot-password', { email }, {}, false);
    }

    static async resetPassword(params: { email: string; otp: string; newPassword: string }): Promise<{ message: string }> {
        return await apiService.post<{ message: string }>('/auth/reset-password', params, {}, false);
    }

    static async getMe(token?: string): Promise<AuthUser> {
        return await apiService.get<AuthUser>('/users/me', token ? { Authorization: `Bearer ${token}` } : {});
    }

    static async onboard(formData: OnboardingPayload, token?: string): Promise<AuthUser> {
        return await apiService.patch<AuthUser>('/users/profile/onboarding', formData, token ? { Authorization: `Bearer ${token}` } : {});
    }
}
