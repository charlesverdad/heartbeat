// The home page: the church buttons come from the Worker's room list (a <meta name="rooms"> it injects), so a campus
// added to ROOMS appears here by itself. "test" is a rehearsal room and stays off the page.
const rooms = (document.querySelector('meta[name="rooms"]')?.content || 'sydney,gold-coast,melbourne,online').split(',').filter((r) => r && r !== 'test');
const name = (r) => r.replace(/-/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());
document.getElementById('churches').replaceChildren(
	...rooms.map((r) => {
		const a = document.createElement('a');
		a.href = `/${r}`;
		a.textContent = name(r);
		return a;
	}),
);
