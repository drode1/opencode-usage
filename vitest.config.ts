import solid from "vite-plugin-solid";
import { defineConfig } from "vitest/config";

export default defineConfig({
	plugins: [solid({ ssr: true })],
	test: {
		include: ["test/**/*.test.ts", "test/**/*.test.tsx"],
		env: {
			TZ: "UTC",
		},
	},
});
