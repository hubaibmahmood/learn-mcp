// Lets src/skills.ts import a skill's Markdown files as text (Vite's ?raw suffix).
declare module "*.md?raw" {
	const text: string;
	export default text;
}
