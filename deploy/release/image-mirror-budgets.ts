// Workflow policy checks the YAML deadlines against these execution budgets.
const previewBuildExecution = 10 + 10 + 45;
const mirrorScheduling = 30;
const observation = 5;

export const mirrorMinutes = {
	source: 7,
	tools: 35,
	plan: 35,
	planWork: 33,
	copyStep: 90, // Two five-minute logins, 75 minutes of registry work, two for mounts, three for finalization.
	upload: 5,
	job: 175,
	ensureJob: 135,
};

export const previewPrepareMinutes = {
	checkout: 5,
	node: 5,
	freeze: 30,
	freezeWork: 29, // Source validation, lookup and dispatch, followed by receipt finalization.
	upload: 5,
	buildWait: previewBuildExecution + 10 + observation,
	buildReadback: 25,
	mirrorWait: mirrorScheduling + mirrorMinutes.job + observation,
	// Part of the mirror scheduling reserve can be spent waiting for the build.
	buildAndMirrorWait: previewBuildExecution + mirrorScheduling + mirrorMinutes.job + observation,
	resolve: 305,
	job: 360,
};
