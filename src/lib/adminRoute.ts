/**
 * The operator dashboard entrance.
 *
 * `/admin` is the only entry point: signed out it redirects to `/admin/login`,
 * signed in it renders the dashboard. It is deliberately not linked from the
 * storefront — the password and the server-issued token remain the real
 * protection.
 */
export const ADMIN_BASE = '/admin';
export const ADMIN_LOGIN_PATH = '/admin/login';
