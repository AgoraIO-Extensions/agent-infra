import { readFileSync } from "node:fs";

const registrations = JSON.parse(
	readFileSync(new URL("./registrations.json", import.meta.url), "utf8"),
);
export const apiInput = {
	templates: registrations.map((registration) => ({
		...registration,
		loadValidation(signal) {
			signal.throwIfAborted();
			return JSON.parse(
				readFileSync(
					new URL(
						`./template-validation-${registration.templateId}.json`,
						import.meta.url,
					),
					"utf8",
				),
			);
		},
	})),
};
