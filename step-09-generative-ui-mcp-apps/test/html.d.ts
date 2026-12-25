// Lets a test import an .html file as text (Vite's ?raw suffix).
declare module "*.html?raw" {
	const html: string;
	export default html;
}
