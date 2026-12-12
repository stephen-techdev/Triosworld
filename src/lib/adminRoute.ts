/**
 * The operator dashboard entrance.
 *
 * The sign-in page is reached by typing /admin (which redirects to
 * /admin/login) or the private path below for a bookmark. It is deliberately
 * not linked from the storefront. The dashboard itself stays on this unlisted
 * route; the password and the server-issued token remain the real protection.
 *
 * Bookmark: https://www.triosworld.in/trios-ops-9x4k/login
 */
export const ADMIN_BASE = '/trios-ops-9x4k';
export const ADMIN_LOGIN_PATH = `${ADMIN_BASE}/login`;
