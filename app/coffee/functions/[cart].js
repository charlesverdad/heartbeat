// A coffee cart's own address, coffee.heartbeatchurch.com.au/<cart>: the address on its printed QR poster. A one-word
// path that could be a cart (no dot, so never a file; not /order, /index and the like) gets the order page, which
// reads the cart from the path. Everything else is served as usual. (Pages answers unknown paths with the iPad page,
// so this can't wait for a 404.)
import { CART_RE, RESERVED_CARTS } from '../public/menu.js';

export async function onRequestGet({ request, next, env, params }) {
	const cart = String(params.cart ?? '');
	if (!CART_RE.test(cart) || RESERVED_CARTS.has(cart)) return next();
	const page = await env.ASSETS.fetch(new URL('/order', request.url));
	return new Response(page.body, { status: page.status, headers: page.headers });
}
