// Workflow policy checks the YAML deadlines against these execution budgets.
export const mirrorMinutes = {
	source: 7,
	tools: 35,
	plan: 35,
	copyStep: 90, // Two five-minute logins, 75 minutes of registry work, two for mounts, three for finalization.
	upload: 5,
	job: 175,
	ensureJob: 135,
};

export const previewPrepareMinutes = {
	checkout: 5,
	node: 5,
	freeze: 30,
	freezeLookup: 25,
	upload: 5,
	buildWait: 65, // 45-minute build plus 20 minutes for preparation, queueing and observation.
	buildReadback: 25,
	mirrorWait: 30 + mirrorMinutes.job + 5, // Scheduling reserve, execution and receipt observation.
	resolve: 305,
	job: 360,
};
