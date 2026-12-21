import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { serialize } from "node:v8";

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const repositoryRoot = resolve(packageRoot, "../..");
const artifactRelativePaths = [
	"packages/contracts/artifacts/openapi/connection-installation-administration.v1.openapi.json",
	"packages/contracts/artifacts/json-schema/browser-capability.v1.schema.json",
	"packages/contracts/artifacts/openapi/enterprise-directory.v1.openapi.json",
	"packages/contracts/artifacts/json-schema/files.v1.schema.json",
	"packages/contracts/artifacts/openapi/files.v1.openapi.json",
	"packages/contracts/artifacts/json-schema/common.v1.schema.json",
	"packages/contracts/artifacts/json-schema/kubernetes-workload.v1.schema.json",
	"packages/contracts/artifacts/json-schema/pilot-delegated.v1.schema.json",
	"packages/contracts/artifacts/json-schema/pilot-sse.v1.schema.json",
	"packages/contracts/artifacts/json-schema/pilot-sse.v2.schema.json",
	"packages/contracts/artifacts/json-schema/registry-manifest.v1.schema.json",
	"packages/contracts/artifacts/json-schema/secret-lifecycle.v1.schema.json",
	"packages/contracts/artifacts/json-schema/worker-result.v1.schema.json",
	"packages/contracts/artifacts/json-schema/runtime.v1.schema.json",
	"packages/contracts/artifacts/json-schema/runtime.v2.schema.json",
	"packages/contracts/artifacts/json-schema/runtime.v3.schema.json",
	"packages/contracts/artifacts/json-schema/runtime.v5.schema.json",
	"packages/contracts/artifacts/json-schema/runtime.v6.schema.json",
	"packages/contracts/artifacts/json-schema/runtime-readiness.v1.schema.json",
	"packages/contracts/artifacts/json-schema/runtime-readiness.v2.schema.json",
	"packages/contracts/artifacts/openapi/common.v1.openapi.json",
	"packages/contracts/artifacts/openapi/browser-capability.v1.openapi.json",
	"packages/contracts/artifacts/openapi/pilot-browser.v1.openapi.json",
	"packages/contracts/artifacts/openapi/pilot-browser.v2.openapi.json",
	"packages/contracts/artifacts/openapi/platform-auth.v1.openapi.json",
	"packages/contracts/artifacts/openapi/platform-auth.v2.openapi.json",
	"packages/contracts/artifacts/openapi/pilot-delegated.v1.openapi.json",
	"packages/contracts/artifacts/openapi/runtime-host.v1.openapi.json",
	"packages/contracts/artifacts/openapi/runtime-host.v2.openapi.json",
	"packages/contracts/artifacts/openapi/runtime-host.v3.openapi.json",
	"packages/contracts/artifacts/openapi/runtime-host.v5.openapi.json",
	"packages/contracts/artifacts/openapi/runtime-host.v6.openapi.json",
	"packages/contracts/artifacts/openapi/runtime-readiness.v1.openapi.json",
	"packages/contracts/artifacts/openapi/runtime-readiness.v2.openapi.json",
	"packages/contracts/artifacts/openapi/standard-template-release.v1.openapi.json",
	"packages/contracts/artifacts/openapi/standard-template-release.v2.openapi.json",
	"packages/contracts/artifacts/openapi/session-compute-recovery.v1.openapi.json",
];
const gitArtifactMaxBufferBytes = 16 * 1024 * 1024;

const unsupportedConstraintKeywords = [
	"dependentSchemas",
	"if",
	"then",
	"else",
	"unevaluatedProperties",
	"unevaluatedItems",
];
const usage =
	"Usage: compatibility.mjs [--prepare-merge-base | --previous path --current path]";

function parseArguments(arguments_) {
	const values = {};
	for (let index = 0; index < arguments_.length; index += 2) {
		const option = arguments_[index];
		const value = arguments_[index + 1];
		if (!value || (option !== "--previous" && option !== "--current")) {
			throw new Error(usage);
		}
		values[option.slice(2)] = value;
	}
	return values;
}

function valueSet(value) {
	if (value === undefined) return [];
	return Array.isArray(value) ? value : [value];
}

function sameValue(left, right) {
	return JSON.stringify(left) === JSON.stringify(right);
}

function unmatchedOptions(options, baseline) {
	const remaining = [...baseline];
	return options.filter((option) => {
		const match = remaining.findIndex((entry) => sameValue(entry, option));
		if (match === -1) return true;
		remaining.splice(match, 1);
		return false;
	});
}

function literalValues(schema) {
	if (!schema || typeof schema !== "object") return undefined;
	if (schema.const !== undefined) return [schema.const];
	return Array.isArray(schema.enum) ? schema.enum : undefined;
}

function literalSchemasAreDisjoint(left, right) {
	const leftValues = literalValues(left);
	const rightValues = literalValues(right);
	if (leftValues !== undefined || rightValues !== undefined) {
		return (
			leftValues !== undefined &&
			rightValues !== undefined &&
			leftValues.every(
				(leftValue) =>
					!rightValues.some((rightValue) => sameValue(leftValue, rightValue)),
			)
		);
	}
	if (
		!left ||
		!right ||
		typeof left !== "object" ||
		typeof right !== "object" ||
		!sameValue(valueSet(left.type), ["object"]) ||
		!sameValue(valueSet(right.type), ["object"])
	) {
		return false;
	}
	const leftRequired = new Set(left.required ?? []);
	const rightRequired = new Set(right.required ?? []);
	return Object.entries(left.properties ?? {}).some(([name, leftProperty]) => {
		if (!leftRequired.has(name) || !rightRequired.has(name)) return false;
		const rightProperty = right.properties?.[name];
		const leftPropertyValues = literalValues(leftProperty);
		const rightPropertyValues = literalValues(rightProperty);
		return (
			leftPropertyValues !== undefined &&
			rightPropertyValues !== undefined &&
			leftPropertyValues.every(
				(leftValue) =>
					!rightPropertyValues.some((rightValue) =>
						sameValue(leftValue, rightValue),
					),
			)
		);
	});
}

function hasSchemaConstraints(value) {
	return (
		value === false ||
		(typeof value === "object" &&
			value !== null &&
			Object.keys(value).length > 0)
	);
}

function compareSubschemaConstraint(previous, current, path, keyword, changes) {
	const previousSchema = previous ?? true;
	const currentSchema = current ?? true;
	if (previousSchema === true) {
		if (hasSchemaConstraints(currentSchema)) {
			changes.push(`narrowed ${path} ${keyword}`);
		}
		return;
	}
	if (previousSchema === false || currentSchema === true) return;
	if (currentSchema === false) {
		changes.push(`narrowed ${path} ${keyword}`);
	} else if (typeof currentSchema === "object" && currentSchema !== null) {
		compareSchema(previousSchema, currentSchema, `${path} ${keyword}`, changes);
	}
}

function schemaIsWidening(previous, current) {
	const changes = [];
	compareSchema(previous, current, "$option", changes);
	return changes.length === 0;
}

function compareSchema(previous, current, path, changes) {
	if (previous === false || current === true) return;
	if (current === false) {
		changes.push(`narrowed ${path} schema`);
		return;
	}
	if (previous === true) {
		if (hasSchemaConstraints(current)) {
			changes.push(`narrowed ${path} schema`);
		}
		return;
	}

	const previousTypes = valueSet(previous.type);
	const currentTypes = valueSet(current.type);
	if (previousTypes.length === 0 && currentTypes.length > 0) {
		changes.push(`narrowed ${path} type`);
	} else if (
		currentTypes.length > 0 &&
		previousTypes.some(
			(type) =>
				!currentTypes.includes(type) &&
				!(type === "integer" && currentTypes.includes("number")),
		)
	) {
		changes.push(
			`retyped ${path} from ${previousTypes.join("|")} to ${currentTypes.join("|")}`,
		);
		return;
	}

	if (previous.const === undefined && current.const !== undefined) {
		changes.push(`narrowed ${path} const`);
	} else if (
		previous.const !== undefined &&
		current.const !== undefined &&
		!sameValue(previous.const, current.const)
	) {
		changes.push(`narrowed ${path} const`);
	}
	if (!Array.isArray(previous.enum) && Array.isArray(current.enum)) {
		if (
			previous.const === undefined ||
			!current.enum.some((entry) => sameValue(entry, previous.const))
		) {
			changes.push(`narrowed ${path} enum`);
		}
	} else if (Array.isArray(previous.enum) && Array.isArray(current.enum)) {
		const currentEnum = current.enum;
		if (
			previous.enum.some(
				(value) => !currentEnum.some((entry) => sameValue(entry, value)),
			)
		) {
			changes.push(`narrowed ${path} enum`);
		}
	}
	for (const keyword of ["oneOf", "anyOf"]) {
		const previousOptions = previous[keyword];
		const currentOptions = current[keyword];
		if (!Array.isArray(previousOptions) && Array.isArray(currentOptions)) {
			// An anyOf adds no restriction when one branch accepts the entire previous schema.
			if (
				keyword !== "anyOf" ||
				!currentOptions.some((option) => schemaIsWidening(previous, option))
			)
				changes.push(`narrowed ${path} ${keyword}`);
		} else if (
			Array.isArray(previousOptions) &&
			Array.isArray(currentOptions)
		) {
			const removedOptions = unmatchedOptions(previousOptions, currentOptions);
			const addedOptions = unmatchedOptions(currentOptions, previousOptions);
			const matchedAdditions = new Set();
			for (let index = removedOptions.length - 1; index >= 0; index -= 1) {
				const previousOption = removedOptions[index];
				const match = addedOptions.findIndex((currentOption) => {
					if (!schemaIsWidening(previousOption, currentOption)) return false;
					if (keyword !== "oneOf" || currentOptions.length === 1) return true;
					const currentIndex = currentOptions.indexOf(currentOption);
					return currentOptions.every(
						(other, otherIndex) =>
							otherIndex === currentIndex ||
							literalSchemasAreDisjoint(currentOption, other),
					);
				});
				if (match !== -1) {
					removedOptions.splice(index, 1);
					matchedAdditions.add(match);
				}
			}
			for (const index of [...matchedAdditions].sort(
				(left, right) => right - left,
			)) {
				addedOptions.splice(index, 1);
			}
			const disjointAdditions = addedOptions.every(
				(option, index) =>
					previousOptions.every((previousOption) =>
						literalSchemasAreDisjoint(option, previousOption),
					) &&
					addedOptions.every(
						(other, otherIndex) =>
							index === otherIndex || literalSchemasAreDisjoint(option, other),
					),
			);
			if (
				removedOptions.length > 0 ||
				(keyword === "oneOf" && !disjointAdditions)
			) {
				changes.push(`narrowed ${path} ${keyword}`);
			}
		}
	}
	const previousAllOf = previous.allOf;
	const currentAllOf = current.allOf;
	if (
		Array.isArray(currentAllOf) &&
		(!Array.isArray(previousAllOf) ||
			currentAllOf.some(
				(option) => !previousAllOf.some((entry) => sameValue(entry, option)),
			))
	) {
		changes.push(`narrowed ${path} allOf`);
	}
	if (previous.$ref === undefined && current.$ref !== undefined) {
		changes.push(`narrowed ${path} $ref`);
	} else if (
		previous.$ref !== undefined &&
		current.$ref !== undefined &&
		previous.$ref !== current.$ref
	) {
		changes.push(`retyped ${path} $ref`);
	}
	if (
		current.not !== undefined &&
		(previous.not === undefined || !sameValue(previous.not, current.not))
	) {
		changes.push(`narrowed ${path} not`);
	}
	for (const keyword of unsupportedConstraintKeywords) {
		if (
			current[keyword] !== undefined &&
			!sameValue(previous[keyword], current[keyword])
		) {
			changes.push(`narrowed ${path} unsupported ${keyword}`);
		}
	}

	const increasingMinimums = ["minLength", "minItems", "minProperties"];
	for (const keyword of increasingMinimums) {
		if (
			typeof current[keyword] === "number" &&
			current[keyword] > (previous[keyword] ?? Number.NEGATIVE_INFINITY)
		) {
			changes.push(`narrowed ${path} ${keyword}`);
		}
	}
	const decreasingMaximums = ["maxLength", "maxItems", "maxProperties"];
	for (const keyword of decreasingMaximums) {
		if (
			typeof current[keyword] === "number" &&
			current[keyword] < (previous[keyword] ?? Number.POSITIVE_INFINITY)
		) {
			changes.push(`narrowed ${path} ${keyword}`);
		}
	}
	const previousMinimum = Math.max(
		previous.minimum ?? Number.NEGATIVE_INFINITY,
		previous.exclusiveMinimum ?? Number.NEGATIVE_INFINITY,
	);
	const currentMinimum = Math.max(
		current.minimum ?? Number.NEGATIVE_INFINITY,
		current.exclusiveMinimum ?? Number.NEGATIVE_INFINITY,
	);
	const previousMinimumExclusive =
		previous.exclusiveMinimum === previousMinimum;
	const currentMinimumExclusive = current.exclusiveMinimum === currentMinimum;
	if (
		currentMinimum > previousMinimum ||
		(currentMinimum === previousMinimum &&
			currentMinimumExclusive &&
			!previousMinimumExclusive)
	) {
		changes.push(
			`narrowed ${path} ${currentMinimumExclusive ? "exclusiveMinimum" : "minimum"}`,
		);
	}
	const previousMaximum = Math.min(
		previous.maximum ?? Number.POSITIVE_INFINITY,
		previous.exclusiveMaximum ?? Number.POSITIVE_INFINITY,
	);
	const currentMaximum = Math.min(
		current.maximum ?? Number.POSITIVE_INFINITY,
		current.exclusiveMaximum ?? Number.POSITIVE_INFINITY,
	);
	const previousMaximumExclusive =
		previous.exclusiveMaximum === previousMaximum;
	const currentMaximumExclusive = current.exclusiveMaximum === currentMaximum;
	if (
		currentMaximum < previousMaximum ||
		(currentMaximum === previousMaximum &&
			currentMaximumExclusive &&
			!previousMaximumExclusive)
	) {
		changes.push(
			`narrowed ${path} ${currentMaximumExclusive ? "exclusiveMaximum" : "maximum"}`,
		);
	}
	if (typeof current.multipleOf === "number") {
		const previousMultiple = previous.multipleOf;
		const ratio = previousMultiple / current.multipleOf;
		const ratioError = Math.abs(ratio - Math.round(ratio));
		if (
			typeof previousMultiple !== "number" ||
			ratioError > Number.EPSILON * Math.max(1, Math.abs(ratio)) * 4
		) {
			changes.push(`narrowed ${path} multipleOf`);
		}
	}
	if (current.uniqueItems === true && previous.uniqueItems !== true) {
		changes.push(`narrowed ${path} uniqueItems`);
	}
	for (const keyword of ["pattern", "format"]) {
		if (
			current[keyword] !== undefined &&
			current[keyword] !== previous[keyword]
		) {
			changes.push(`narrowed ${path} ${keyword}`);
		}
	}

	const previousRequired = new Set(previous.required ?? []);
	for (const name of current.required ?? []) {
		if (!previousRequired.has(name))
			changes.push(`narrowed ${path}.${name} required`);
	}
	for (const [property, currentDependencies] of Object.entries(
		current.dependentRequired ?? {},
	)) {
		const previousDependencies = new Set(
			previous.dependentRequired?.[property] ?? [],
		);
		for (const dependency of currentDependencies) {
			if (!previousDependencies.has(dependency)) {
				changes.push(
					`narrowed ${path}.${property} dependentRequired ${dependency}`,
				);
			}
		}
	}
	compareSubschemaConstraint(
		previous.additionalProperties,
		current.additionalProperties,
		path,
		"additionalProperties",
		changes,
	);
	compareSubschemaConstraint(
		previous.propertyNames,
		current.propertyNames,
		path,
		"propertyNames",
		changes,
	);

	for (const [name, schema] of Object.entries(previous.properties ?? {})) {
		const currentSchema = current.properties?.[name];
		if (currentSchema === undefined) {
			const matchingPatterns = Object.entries(
				current.patternProperties ?? {},
			).filter(([pattern]) => new RegExp(pattern).test(name));
			if (matchingPatterns.length > 0) {
				for (const [pattern, patternSchema] of matchingPatterns) {
					compareSubschemaConstraint(
						schema,
						patternSchema,
						`${path}.${name}`,
						`patternProperties ${pattern}`,
						changes,
					);
				}
			} else {
				compareSubschemaConstraint(
					schema,
					current.additionalProperties,
					`${path}.${name}`,
					"property",
					changes,
				);
			}
			continue;
		}
		compareSchema(schema, currentSchema, `${path}.${name}`, changes);
	}
	for (const [name, schema] of Object.entries(current.properties ?? {})) {
		if (previous.properties?.[name] !== undefined) continue;
		const matchingPatterns = Object.entries(
			previous.patternProperties ?? {},
		).filter(([pattern]) => new RegExp(pattern).test(name));
		if (matchingPatterns.length > 0) {
			for (const [pattern, patternSchema] of matchingPatterns) {
				compareSubschemaConstraint(
					patternSchema,
					schema,
					`${path}.${name}`,
					`property ${pattern}`,
					changes,
				);
			}
		} else {
			compareSubschemaConstraint(
				previous.additionalProperties,
				schema,
				`${path}.${name}`,
				"property",
				changes,
			);
		}
	}
	for (const [pattern, schema] of Object.entries(
		current.patternProperties ?? {},
	)) {
		const previousPatternSchema = previous.patternProperties?.[pattern];
		compareSubschemaConstraint(
			previousPatternSchema ?? previous.additionalProperties,
			schema,
			`${path}.${pattern}`,
			"patternProperties",
			changes,
		);
		if (previousPatternSchema === undefined) {
			const expression = new RegExp(pattern);
			for (const [name, propertySchema] of Object.entries(
				previous.properties ?? {},
			)) {
				if (!expression.test(name)) continue;
				compareSubschemaConstraint(
					propertySchema,
					schema,
					`${path}.${name}`,
					`patternProperties ${pattern}`,
					changes,
				);
			}
		}
	}
	for (const [pattern, schema] of Object.entries(
		previous.patternProperties ?? {},
	)) {
		if (current.patternProperties?.[pattern] !== undefined) continue;
		compareSubschemaConstraint(
			schema,
			current.additionalProperties,
			`${path}.${pattern}`,
			"patternProperties",
			changes,
		);
	}
	compareSubschemaConstraint(
		previous.items,
		current.items,
		`${path}[]`,
		"items",
		changes,
	);
	const previousPrefixItems = Array.isArray(previous.prefixItems)
		? previous.prefixItems
		: [];
	const currentPrefixItems = Array.isArray(current.prefixItems)
		? current.prefixItems
		: [];
	for (const [index, currentPrefixItem] of currentPrefixItems.entries()) {
		compareSubschemaConstraint(
			previousPrefixItems[index] ?? previous.items,
			currentPrefixItem,
			`${path}[${index}]`,
			"prefixItems",
			changes,
		);
	}
	for (
		let index = currentPrefixItems.length;
		index < previousPrefixItems.length;
		index += 1
	) {
		compareSubschemaConstraint(
			previousPrefixItems[index],
			current.items,
			`${path}[${index}]`,
			"prefixItems",
			changes,
		);
	}
	const previousContains = previous.contains;
	const currentContains = current.contains;
	if (currentContains !== undefined) {
		compareSubschemaConstraint(
			previousContains,
			currentContains,
			path,
			"contains",
			changes,
		);
		const previousMinContains =
			previousContains === undefined ? 0 : (previous.minContains ?? 1);
		const currentMinContains = current.minContains ?? 1;
		if (currentMinContains > previousMinContains) {
			changes.push(`narrowed ${path} minContains`);
		}
		const previousMaxContains =
			previousContains === undefined
				? Number.POSITIVE_INFINITY
				: (previous.maxContains ?? Number.POSITIVE_INFINITY);
		const currentMaxContains = current.maxContains ?? Number.POSITIVE_INFINITY;
		if (currentMaxContains < previousMaxContains) {
			changes.push(`narrowed ${path} maxContains`);
		}
	}
	for (const [name, schema] of Object.entries(previous.$defs ?? {})) {
		const currentSchema = current.$defs?.[name];
		if (currentSchema !== undefined) {
			compareSchema(schema, currentSchema, `${path}.$defs.${name}`, changes);
		} else {
			changes.push(`removed ${path}.$defs.${name}`);
		}
	}
}

function hasExactObjectKeys(value, keys) {
	return (
		value !== null &&
		typeof value === "object" &&
		!Array.isArray(value) &&
		sameValue(Object.keys(value).sort(), [...keys].sort())
	);
}

function isModelSelectionFallbackOpenApiAddition(previous, current) {
	const componentName = "ModelSelectionFallbackEventV1";
	const persistedName = "PersistedConversationEventV1";
	const fallbackRef = {
		$ref: "#/components/schemas/ModelSelectionFallbackEventV1",
	};
	const previousSchemas = previous.components?.schemas ?? {};
	const currentSchemas = current.components?.schemas ?? {};
	if (
		Object.hasOwn(previousSchemas, componentName) ||
		!Object.hasOwn(currentSchemas, componentName) ||
		!sameValue(
			Object.keys(currentSchemas)
				.filter((name) => !Object.hasOwn(previousSchemas, name))
				.sort(),
			[componentName],
		)
	) {
		return false;
	}

	const previousOptions = previousSchemas[persistedName]?.oneOf;
	const currentOptions = currentSchemas[persistedName]?.oneOf;
	if (!Array.isArray(previousOptions) || !Array.isArray(currentOptions)) {
		return false;
	}
	const addedOptions = unmatchedOptions(currentOptions, previousOptions);
	if (
		unmatchedOptions(previousOptions, currentOptions).length !== 0 ||
		addedOptions.length !== 1 ||
		!sameValue(addedOptions[0], fallbackRef)
	) {
		return false;
	}

	const fallback = currentSchemas[componentName];
	const payload = fallback?.properties?.payload;
	const payloadFields = ["modelOptionId", "reasoningLevel", "reason"];
	if (
		fallback?.type !== "object" ||
		fallback.additionalProperties !== false ||
		!hasExactObjectKeys(payload, [
			"additionalProperties",
			"properties",
			"required",
			"type",
		]) ||
		payload.type !== "object" ||
		payload.additionalProperties !== false ||
		!hasExactObjectKeys(payload.properties, payloadFields) ||
		!Array.isArray(payload.required) ||
		!sameValue([...payload.required].sort(), [...payloadFields].sort()) ||
		!sameValue(payload.properties.modelOptionId, {
			minLength: 1,
			type: "string",
		}) ||
		!sameValue(payload.properties.reasoningLevel, {
			minLength: 1,
			type: "string",
		}) ||
		!sameValue(payload.properties.reason, {
			const: "selection_unavailable",
			type: "string",
		}) ||
		!sameValue(fallback.properties.type, {
			const: "model.selection.fell_back",
			type: "string",
		}) ||
		!previousOptions.every((option) =>
			literalSchemasAreDisjoint(fallback, option),
		)
	) {
		return false;
	}

	const envelopeTemplate = previousOptions[0];
	if (!envelopeTemplate?.properties) return false;
	const normalizedFallback = structuredClone(fallback);
	normalizedFallback.properties.type = envelopeTemplate.properties.type;
	normalizedFallback.properties.payload = envelopeTemplate.properties.payload;
	if (!sameValue(normalizedFallback, envelopeTemplate)) return false;

	const normalized = structuredClone(current);
	delete normalized.components.schemas[componentName];
	const normalizedOptions = normalized.components.schemas[persistedName].oneOf;
	const fallbackIndex = normalizedOptions.findIndex((option) =>
		sameValue(option, fallbackRef),
	);
	if (fallbackIndex === -1) return false;
	normalizedOptions.splice(fallbackIndex, 1);
	return sameValue(previous, normalized);
}

// #1266 admits the Runtime-owned model directory and the Platform model
// projection. The additions are versioned and must be removable without
// changing any previously published operation or schema.
function isCustomAgentModelSelectionOpenApiAddition(previous, current) {
	const commandSchema = "ExecutionGrantCommandV1";
	const command = "model-directory.read";
	const runtimeSchemas = [
		"RuntimeModelDirectoryRequestV1",
		"RuntimeModelDirectoryDispatchRequestV1",
		"RuntimeModelDirectoryResponseV1",
	];
	const runtimeHasSchemas = runtimeSchemas.some(
		(name) => previous.components?.schemas?.[name] !== undefined,
	);
	const currentHasSchemas = runtimeSchemas.every(
		(name) => current.components?.schemas?.[name] !== undefined,
	);
	const previousHasPublishedDirectory =
		previous.components?.schemas?.RuntimeModelDirectoryRequestV1 !==
			undefined &&
		previous.components?.schemas?.RuntimeModelDirectoryResponseV1 !== undefined;
	if (
		previousHasPublishedDirectory &&
		previous.components?.schemas?.RuntimeModelDirectoryDispatchRequestV1 ===
			undefined &&
		current.components?.schemas?.RuntimeModelDirectoryDispatchRequestV1 !==
			undefined
	) {
		const normalized = structuredClone(current);
		delete normalized.components.schemas.RuntimeModelDirectoryDispatchRequestV1;
		return findBreakingChanges(previous, normalized).length === 0;
	}
	if (runtimeHasSchemas) return false;
	const previousCommands = previous.components?.schemas?.[commandSchema]?.enum;
	const currentCommands = current.components?.schemas?.[commandSchema]?.enum;
	const addition = {
		command,
		schemas: currentHasSchemas
			? Object.fromEntries(
					runtimeSchemas.map((name) => [
						name,
						current.components.schemas[name],
					]),
				)
			: {},
	};
	const fingerprint = createHash("sha256")
		.update(JSON.stringify(addition))
		.digest("hex");
	if (
		!currentHasSchemas &&
		fingerprint !==
			"a4f9bbd58f3540591efb5f55bb5c6a296f1711a03e0c1fcbfb3eee47d11ded89"
	)
		return false;
	if (
		currentHasSchemas &&
		fingerprint !==
			"86876308c8233f9c95306b421e6bd622c60e974f6213e47e95830e14d14f9ba6"
	)
		return false;
	if (
		!Array.isArray(previousCommands) ||
		!Array.isArray(currentCommands) ||
		previousCommands.includes(command) ||
		!currentCommands.includes(command) ||
		currentCommands.length !== previousCommands.length + 1 ||
		!currentCommands.every(
			(value) => value === command || previousCommands.includes(value),
		) ||
		(runtimeHasSchemas && !currentHasSchemas) ||
		(!runtimeHasSchemas &&
			currentHasSchemas &&
			previous.components?.schemas?.RuntimeModelDirectoryRequestV1 !==
				undefined)
	)
		return false;
	const normalized = structuredClone(current);
	normalized.components.schemas[commandSchema].enum = currentCommands.filter(
		(value) => value !== command,
	);
	if (currentHasSchemas) {
		for (const name of runtimeSchemas)
			delete normalized.components.schemas[name];
	}
	return findBreakingChanges(previous, normalized).length === 0;
}

// #851 persists the non-sensitive JSON-RPC identity for Host-owned ACP tool
// facts. The fields are optional and only widen the existing tool branch.
function isRuntimeOperationIdentityOpenApiAddition(previous, current) {
	const previousFact = previous.components?.schemas?.RuntimeOperationFactV2;
	const currentFact = current.components?.schemas?.RuntimeOperationFactV2;
	if (
		!previousFact ||
		!currentFact ||
		!Array.isArray(previousFact.oneOf) ||
		!Array.isArray(currentFact.oneOf) ||
		previousFact.oneOf.length !== currentFact.oneOf.length
	)
		return isDeepStrictEqual(previous, stripRuntimeOperationIdentity(current));
	const previousTool = previousFact.oneOf.find(
		(option) => option.properties?.kind?.const === "tool",
	);
	const currentTool = currentFact.oneOf.find(
		(option) => option.properties?.kind?.const === "tool",
	);
	if (!previousTool || !currentTool) return false;
	if (
		previousTool.properties?.rpcRequestId !== undefined ||
		previousTool.properties?.requestDigest !== undefined ||
		currentTool.properties?.rpcRequestId === undefined ||
		currentTool.properties?.requestDigest === undefined
	)
		return false;
	const normalized = structuredClone(current);
	const normalizedTool =
		normalized.components.schemas.RuntimeOperationFactV2.oneOf.find(
			(option) => option.properties?.kind?.const === "tool",
		);
	if (!normalizedTool) return false;
	delete normalizedTool.properties.rpcRequestId;
	delete normalizedTool.properties.requestDigest;
	return isDeepStrictEqual(previous, normalized);
}

// Native capability Invocation V2 (browser -> Core) is an additive strict body
// union on the existing native capability route: the V1 request schema and all
// existing operations stay byte-compatible, and V1 stays attachment-free.
function isNativeCapabilityInvocationV2OpenApiAddition(previous, current) {
	const added =
		current.components?.schemas?.NativeCapabilityInvocationRequestV2;
	if (
		!added ||
		previous.components?.schemas?.NativeCapabilityInvocationRequestV2
	)
		return false;
	const normalized = structuredClone(current);
	delete normalized.components.schemas.NativeCapabilityInvocationRequestV2;
	let replaced = false;
	for (const pathItem of Object.values(normalized.paths ?? {})) {
		for (const operation of Object.values(pathItem ?? {})) {
			const schema =
				operation?.requestBody?.content?.["application/json"]?.schema;
			if (!Array.isArray(schema?.anyOf) || schema.anyOf.length !== 2) continue;
			const references = schema.anyOf.map((entry) => entry?.$ref);
			if (
				!references.includes(
					"#/components/schemas/NativeCapabilityInvocationRequestV1",
				) ||
				!references.includes(
					"#/components/schemas/NativeCapabilityInvocationRequestV2",
				)
			)
				continue;
			operation.requestBody.content["application/json"].schema = {
				$ref: "#/components/schemas/NativeCapabilityInvocationRequestV1",
			};
			replaced = true;
		}
	}
	return replaced && isDeepStrictEqual(previous, normalized);
}

// SPEC §11.4 permits only the strict, explicit V3 stateful-command input.
// Existing request variants, responses, security and other paths stay exact.
function isNativeCapabilityInvocationV3OpenApiAddition(previous, current) {
	const name = "NativeCapabilityInvocationRequestV3";
	const path =
		"/api/v2/conversations/{conversationId}/native-capability/invoke";
	const base =
		previous.components?.schemas?.NativeCapabilityInvocationRequestV1;
	const added = current.components?.schemas?.[name];
	if (!base || !added || previous.components?.schemas?.[name]) return false;
	const selection = {
		additionalProperties: false,
		properties: {
			schemaVersion: { const: 1, type: "number" },
			modelOptionId: { minLength: 1, type: "string" },
			reasoningLevel: { minLength: 1, type: "string" },
		},
		required: ["schemaVersion", "modelOptionId", "reasoningLevel"],
		type: "object",
	};
	if (
		!isDeepStrictEqual(added, {
			...base,
			properties: {
				...base.properties,
				schemaVersion: { const: 3, type: "number" },
				selection,
			},
			required: [...base.required, "schemaVersion", "selection"],
		})
	)
		return false;
	const normalized = structuredClone(current);
	const body =
		normalized.paths?.[path]?.post?.requestBody?.content?.["application/json"];
	const reference = (version) => ({
		$ref: `#/components/schemas/NativeCapabilityInvocationRequestV${version}`,
	});
	if (
		!isDeepStrictEqual(body?.schema, {
			anyOf: [reference(1), reference(2), reference(3)],
		})
	)
		return false;
	body.schema = { anyOf: [reference(1), reference(2)] };
	delete normalized.components.schemas[name];
	return isDeepStrictEqual(previous, normalized);
}

// Browser handoff is an additive, authenticated V3 control route. Its request
// and response schemas are new components; the existing Runtime routes remain
// byte-compatible.
function isRuntimeBrowserHandoffOpenApiAddition(previous, current) {
	const path = "/internal/runtime/v3/browser/handoff";
	if (
		previous.paths?.[path] !== undefined ||
		current.paths?.[path] === undefined
	)
		return false;
	const normalized = structuredClone(current);
	delete normalized.paths[path];
	const previousSchemas = previous.components?.schemas ?? {};
	for (const name of [
		"RuntimeBrowserHandoffRequestV3",
		"RuntimeBrowserHandoffResponseV3",
	]) {
		if (previousSchemas[name] !== undefined) return false;
		delete normalized.components.schemas[name];
	}
	for (const [name, addition] of [
		["RuntimeControlCommandV2", "browser.handoff"],
		["RuntimeControlReasonV2", "browser_handoff"],
	]) {
		const previousEnum = previousSchemas[name]?.enum;
		const currentEnum = normalized.components?.schemas?.[name]?.enum;
		if (!Array.isArray(previousEnum) || !Array.isArray(currentEnum))
			return false;
		if (previousEnum.includes(addition)) return false;
		normalized.components.schemas[name].enum = currentEnum.filter(
			(value) => value !== addition,
		);
	}
	return isDeepStrictEqual(previous, normalized);
}

// Browser side-effect confirmation is an additive authenticated V3 control
// route; existing Runtime and handoff bytes remain unchanged.
function isRuntimeBrowserSideEffectOpenApiAddition(previous, current) {
	const path = "/internal/runtime/v3/browser/side-effect";
	if (
		previous.paths?.[path] !== undefined ||
		current.paths?.[path] === undefined
	)
		return false;
	const normalized = structuredClone(current);
	delete normalized.paths[path];
	const previousSchemas = previous.components?.schemas ?? {};
	for (const name of [
		"RuntimeBrowserSideEffectConfirmationRequestV3",
		"RuntimeBrowserSideEffectConfirmationResponseV3",
	]) {
		if (previousSchemas[name] !== undefined) return false;
		delete normalized.components.schemas[name];
	}
	for (const [name, addition] of [
		["RuntimeControlCommandV2", "browser.side_effect"],
		["RuntimeControlReasonV2", "browser_side_effect"],
	]) {
		const previousEnum = previousSchemas[name]?.enum;
		const currentEnum = normalized.components?.schemas?.[name]?.enum;
		if (!Array.isArray(previousEnum) || !Array.isArray(currentEnum))
			return false;
		if (previousEnum.includes(addition)) return false;
		normalized.components.schemas[name].enum = currentEnum.filter(
			(value) => value !== addition,
		);
	}
	return isDeepStrictEqual(previous, normalized);
}

function stripRuntimeOperationIdentity(value) {
	if (Array.isArray(value)) return value.map(stripRuntimeOperationIdentity);
	if (!value || typeof value !== "object") return value;
	const copy = Object.fromEntries(
		Object.entries(value).map(([key, child]) => [
			key,
			stripRuntimeOperationIdentity(child),
		]),
	);
	if (
		copy.properties?.kind?.const === "tool" &&
		copy.properties.requestDigest !== undefined &&
		copy.properties.rpcRequestId !== undefined
	) {
		delete copy.properties.requestDigest;
		delete copy.properties.rpcRequestId;
	}
	return copy;
}

// #1266 admits the GET side of the existing model-selection route and its
// projection schema. The PUT route and all prior components remain exact.
// #2028 adds the compatibility result to each standard-template fan-out target.
function isStandardTemplateReleaseCompatibilityOpenApiAddition(
	previous,
	current,
) {
	const path = "/internal/ops/standard-template-releases/{releaseId}/apply-all";
	const statuses = ["202", "207"];
	const previousOperation = previous.paths?.[path]?.post;
	const currentOperation = current.paths?.[path]?.post;
	if (previousOperation === undefined || currentOperation === undefined)
		return false;
	const previousItems = statuses.map(
		(status) =>
			previousOperation.responses?.[status]?.content?.["application/json"]
				?.schema?.properties?.targets?.items,
	);
	const currentItems = statuses.map(
		(status) =>
			currentOperation.responses?.[status]?.content?.["application/json"]
				?.schema?.properties?.targets?.items,
	);
	if (
		previousItems.some((item) => item === undefined) ||
		currentItems.some((item) => item === undefined) ||
		previousItems.some(
			(item) => item.properties?.compatibility !== undefined,
		) ||
		currentItems.some((item) => item.properties?.compatibility === undefined) ||
		!sameValue(
			currentItems[0].properties.compatibility,
			currentItems[1].properties.compatibility,
		) ||
		currentItems.some(
			(item) =>
				!item.required?.includes("compatibility") ||
				item.required.filter((name) => name === "compatibility").length !== 1,
		)
	)
		return false;
	const normalized = structuredClone(current);
	for (const status of statuses) {
		const item =
			normalized.paths[path].post.responses[status].content["application/json"]
				.schema.properties.targets.items;
		delete item.properties.compatibility;
		item.required = item.required.filter((name) => name !== "compatibility");
	}
	return findBreakingChanges(previous, normalized).length === 0;
}

function isCustomAgentModelProjectionOpenApiAddition(previous, current) {
	const path = "/api/v1/conversations/{conversationId}/model-selection";
	const schema = "ConversationModelSelectionProjectionV1";
	if (
		previous.paths?.[path]?.get !== undefined ||
		previous.components?.schemas?.[schema] !== undefined ||
		current.paths?.[path]?.get === undefined ||
		current.components?.schemas?.[schema] === undefined
	)
		return false;
	const fingerprint = createHash("sha256")
		.update(
			JSON.stringify({
				get: current.paths[path].get,
				schema: current.components.schemas[schema],
			}),
		)
		.digest("hex");
	if (
		fingerprint !==
		"1e2db2356ab7527e287133ff308dfb93ae0560a6cca67ca2ba15e2559926259a"
	)
		return false;
	const normalized = structuredClone(current);
	delete normalized.paths[path].get;
	delete normalized.components.schemas[schema];
	return findBreakingChanges(previous, normalized).length === 0;
}

function isAgentSummaryOpenApiAddition(previous, current) {
	const componentName = "ExecutionProcessSummaryV1";
	const previousOptions = previous.components?.schemas?.[componentName]?.oneOf;
	const currentOptions = current.components?.schemas?.[componentName]?.oneOf;
	if (!Array.isArray(previousOptions) || !Array.isArray(currentOptions)) {
		return false;
	}
	const addedOptions = unmatchedOptions(currentOptions, previousOptions);
	if (
		unmatchedOptions(previousOptions, currentOptions).length !== 0 ||
		addedOptions.length !== 1
	) {
		return false;
	}

	const summary = addedOptions[0];
	const template = previousOptions[0];
	const fields = ["callId", "category", "kind", "occurredAt", "summary"];
	if (
		summary?.type !== "object" ||
		summary.additionalProperties !== false ||
		!hasExactObjectKeys(summary, [
			"additionalProperties",
			"properties",
			"required",
			"type",
		]) ||
		!hasExactObjectKeys(summary.properties, fields) ||
		!sameValue(summary.required, [
			"occurredAt",
			"kind",
			"category",
			"summary",
		]) ||
		!sameValue(summary.properties.kind, {
			const: "agent_summary",
			type: "string",
		}) ||
		!sameValue(summary.properties.category, {
			enum: ["status", "model_call", "connection_call"],
			type: "string",
		}) ||
		!sameValue(summary.properties.callId, {
			minLength: 1,
			type: "string",
		}) ||
		!sameValue(
			summary.properties.occurredAt,
			template?.properties?.occurredAt,
		) ||
		!sameValue(summary.properties.summary, template?.properties?.summary) ||
		!previousOptions.every((option) =>
			literalSchemasAreDisjoint(summary, option),
		)
	) {
		return false;
	}

	const normalized = structuredClone(current);
	const normalizedOptions = normalized.components.schemas[componentName].oneOf;
	const summaryIndex = normalizedOptions.findIndex((option) =>
		sameValue(option, summary),
	);
	if (summaryIndex === -1) return false;
	normalizedOptions.splice(summaryIndex, 1);
	return sameValue(previous, normalized);
}

// #508 exposes only the original accepted V4 binding through a V3 control read.
// The #4518 header changes only the representation of a verified pre-send refusal.
function isNativeRefusalHeaderAddition(previous, current) {
	for (const [path, id] of [
		["/internal/runtime/v3/status", "recoverRuntimeStatusV3"],
		["/internal/runtime/v6/native-capability", "invokeNativeCapabilityV6"],
	]) {
		const prior = previous.paths?.[path]?.post;
		const post = current.paths?.[path]?.post;
		if (prior?.operationId !== id || post?.operationId !== id) continue;
		const restored = structuredClone(current);
		const response = post.responses?.[409];
		if (
			prior.responses?.[409]?.headers === undefined &&
			isDeepStrictEqual(response?.headers, {
				"x-runtime-native-command-refusal-reason": {
					required: false,
					schema: { type: "string", enum: ["authorization_expired"] },
				},
			})
		) {
			delete restored.paths[path].post.responses[409].headers;
		}
		if (
			!isDeepStrictEqual(post.parameters, [
				{
					in: "header",
					name: "x-runtime-capabilities",
					required: false,
					schema: { type: "string", enum: ["native-command-refusal-v1"] },
					description:
						"Requests HTTP 409 RUNTIME_NATIVE_COMMAND_NOT_SUBMITTED for a confirmed pre-send refusal. Without this capability, a confirmed refusal or a lookup of an unconfirmed V6 command returns retryable HTTP 503 RUNTIME_ACCEPTANCE_UNKNOWN.",
				},
			])
		)
			continue;
		if (prior.parameters === undefined)
			delete restored.paths[path].post.parameters;
		if (sameValue(previous, restored)) return true;
	}
	return false;
}

function isRuntimeOriginalBindingV3OpenApiAddition(previous, current) {
	const path = "/internal/runtime/v3/original-binding";
	const responseName = "RuntimeOriginalBindingResponseV3";
	if (
		previous.paths?.[path] !== undefined ||
		previous.components?.schemas?.[responseName] !== undefined
	)
		return false;
	const addition = {
		path: current.paths?.[path],
		response: current.components?.schemas?.[responseName],
	};
	if (
		createHash("sha256").update(JSON.stringify(addition)).digest("hex") !==
		"1347a9c19999f2a62f397fa830faa1d12308c6590dc89f0ce20f668373073325"
	)
		return false;
	const normalized = structuredClone(current);
	delete normalized.paths[path];
	delete normalized.components.schemas[responseName];
	return sameValue(previous, normalized);
}

// #2450 adds the authenticated RuntimeHost native Skill execution route.
function isRuntimeNativeCapabilityV3OpenApiAddition(previous, current) {
	const path = "/internal/runtime/v3/native-capability";
	const requestName = "RuntimeNativeCapabilityRequestV3";
	const commandName = "RuntimeBusinessCommandV2";
	if (
		previous.paths?.[path] !== undefined ||
		previous.components?.schemas?.[requestName] !== undefined ||
		previous.components?.schemas?.[commandName] === undefined
	)
		return false;
	const addition = {
		path: current.paths?.[path],
		request: current.components?.schemas?.[requestName],
		command: current.components?.schemas?.[commandName],
	};
	if (
		createHash("sha256").update(JSON.stringify(addition)).digest("hex") !==
		"3c0135368c1cddfabb686321ab3c463918d7ef66863bd810eb5e3395cd9e6b59"
	)
		return false;
	const normalized = structuredClone(current);
	delete normalized.paths[path];
	delete normalized.components.schemas[requestName];
	const commands = normalized.components.schemas[commandName].enum;
	if (
		!Array.isArray(commands) ||
		!commands.includes("native-capability.invoke")
	)
		return false;
	commands.splice(commands.indexOf("native-capability.invoke"), 1);
	return sameValue(previous, normalized);
}

// #2583 extends the already published V3 native capability request with the
// reviewed command kind and source-version binding. Existing Skill clients
// remain represented by the normalized previous schema.
function isRuntimeNativeCapabilityV3CommandExtension(previous, current) {
	const requestName = "RuntimeNativeCapabilityRequestV3";
	const previousRequest = previous.components?.schemas?.[requestName];
	const currentRequest = current.components?.schemas?.[requestName];
	if (!previousRequest || !currentRequest) return false;
	if (previousRequest.properties?.capabilitySourceVersion !== undefined)
		return false;
	const normalized = structuredClone(current);
	const request = normalized.components.schemas[requestName];
	if (
		!request.properties?.capabilityKind ||
		!request.properties?.capabilitySourceVersion ||
		!Array.isArray(request.required) ||
		!request.required.includes("capabilitySourceVersion")
	)
		return false;
	request.properties.capabilityKind = structuredClone(
		previousRequest.properties?.capabilityKind,
	);
	delete request.properties.capabilitySourceVersion;
	request.required = request.required.filter(
		(name) => name !== "capabilitySourceVersion",
	);
	return sameValue(previous, normalized);
}

function normalizeRuntimeNativeCapabilityV3CommandJsonSchemaAddition(
	previous,
	current,
) {
	const requestName = "RuntimeNativeCapabilityRequestV3";
	const previousRequest = previous.$defs?.[requestName];
	const currentRequest = current.$defs?.[requestName];
	if (!previousRequest || !currentRequest) return current;
	if (previousRequest.properties?.capabilitySourceVersion !== undefined)
		return current;
	const normalized = structuredClone(current);
	const request = normalized.$defs[requestName];
	if (
		!request.properties?.capabilityKind ||
		!request.properties?.capabilitySourceVersion ||
		!Array.isArray(request.required) ||
		!request.required.includes("capabilitySourceVersion")
	)
		return current;
	request.properties.capabilityKind = structuredClone(
		previousRequest.properties?.capabilityKind,
	);
	delete request.properties.capabilitySourceVersion;
	request.required = request.required.filter(
		(name) => name !== "capabilitySourceVersion",
	);
	return normalized;
}

function isRuntimeStatusRecoveryOpenApiAddition(previous, current) {
	const path = "/internal/runtime/v2/status";
	const requestName = "RuntimeStatusRequestV2";
	const responseName = "RuntimeStatusResponseV2";
	const previousSchemas = previous.components?.schemas;
	const currentSchemas = current.components?.schemas;
	const addedPath = current.paths?.[path];
	const request = currentSchemas?.[requestName];
	const response = currentSchemas?.[responseName];
	const additionDigest = createHash("sha256")
		.update(JSON.stringify({ path: addedPath, request, response }))
		.digest("hex");
	if (
		previous.paths?.[path] !== undefined ||
		previousSchemas?.[requestName] !== undefined ||
		previousSchemas?.[responseName] !== undefined ||
		additionDigest !==
			"510b6dba362d2775a80c93fa454014f1fc0bdf2a2651f4aa1e7d15d84f6c9ddf"
	) {
		return false;
	}
	const normalized = structuredClone(current);
	delete normalized.paths[path];
	delete normalized.components.schemas[requestName];
	delete normalized.components.schemas[responseName];
	return sameValue(previous, normalized);
}

// Checkpoint-capable Workers opt in with the original Execution sequence.
function isRuntimeCheckpointRecoveryOpenApiAddition(previous, current) {
	const normalized = structuredClone(current);
	const schemas = normalized.components?.schemas;
	const request = schemas?.RuntimeStatusRequestV3;
	const response = schemas?.RuntimeStatusResponseV3;
	const field = "requiredCheckpointSequence";
	if (
		!sameValue(request?.properties?.[field], {
			exclusiveMinimum: 0,
			maximum: Number.MAX_SAFE_INTEGER,
			type: "integer",
		}) ||
		request.required?.includes(field) ||
		!Array.isArray(response?.oneOf)
	)
		return false;
	const missing = response.oneOf.findIndex(
		(option) => option?.properties?.outcome?.const === "evidence_missing",
	);
	const notFound = response.oneOf.find(
		(option) => option?.properties?.outcome?.const === "not_found",
	);
	if (missing < 0 || !notFound) return false;
	const addition = structuredClone(notFound);
	addition.properties.outcome.const = "evidence_missing";
	addition.properties.restoredCheckpointSequence = {
		maximum: Number.MAX_SAFE_INTEGER,
		minimum: 0,
		type: "integer",
	};
	addition.properties = Object.fromEntries(
		Object.entries(addition.properties).sort(([a], [b]) => a.localeCompare(b)),
	);
	addition.required.push("restoredCheckpointSequence");
	if (!sameValue(addition, response.oneOf[missing])) return false;
	delete request.properties[field];
	response.oneOf.splice(missing, 1);
	return sameValue(previous, normalized);
}

// Only the exact optional CheckpointWrite binding may extend these Host requests.
function isRuntimeCheckpointWriteOpenApiAddition(previous, current) {
	const normalized = structuredClone(current);
	const priorSchemas = previous.components?.schemas;
	const schemas = normalized.components?.schemas;
	const names = [
		"RuntimeSubmitTurnRequestV4",
		"RuntimeNativeCapabilityRequestV4",
		"RuntimeNativeCapabilityRequestV5",
		"RuntimeNativeCapabilityRequestV6",
	];
	let removed = false;
	for (const name of names) {
		const schema = schemas?.[name];
		const field = schema?.properties?.workspaceCheckpoint;
		if (!field || priorSchemas?.[name]?.properties?.workspaceCheckpoint)
			continue;
		const digest = createHash("sha256")
			.update(JSON.stringify(field))
			.digest("hex");
		if (
			schema.required?.includes("workspaceCheckpoint") ||
			digest !==
				"f23963fda2ab1a7ab5fa7e353658aa12e312cbd9115f84c1136a8861856ecc58"
		)
			return false;
		delete schema.properties.workspaceCheckpoint;
		removed = true;
	}
	return removed && sameValue(previous, normalized);
}

// #2097 adds an optional durable busy outcome to the V3 recovery projection.
function isRuntimeStatusBusyOutcomeOpenApiAddition(previous, current) {
	const responseName = "RuntimeStatusResponseV3";
	if (
		previous.components?.schemas?.[responseName] === undefined ||
		current.components?.schemas?.[responseName] === undefined
	)
		return false;
	const normalized = structuredClone(current);
	const response = normalized.components.schemas[responseName];
	const found = response.oneOf?.find(
		(option) => option?.properties?.outcome?.const === "found",
	);
	if (
		!sameValue(found?.properties?.operationOutcome, {
			const: "busy",
			type: "string",
		})
	)
		return false;
	delete found.properties.operationOutcome;
	return sameValue(previous, normalized);
}

// #3017 只给 submit V2 及以上的 Runtime 操作结果联合新增一个稳定脱敏、不可重试的 rejected
// 成员 RUNTIME_SESSION_BLOCKED。成员内容逐字段固定，且只允许出现在 V2 结果组件和
// V3/V4/V5/V6 响应的 result 联合中；V1 结果不扩展，删除新增成员后须与基线逐字节一致。
// #3314 以同一规则新增 RUNTIME_FILE_INPUT_REJECTED（附件读取在原生副作用前被平台明确拒绝）。
function runtimeRejectedResult(code, message) {
	return {
		additionalProperties: false,
		properties: {
			code: { const: code, type: "string" },
			message: { const: message, type: "string" },
			outcome: { const: "rejected", type: "string" },
			retryable: { const: false, type: "boolean" },
		},
		required: ["outcome", "code", "message", "retryable"],
		type: "object",
	};
}
const runtimeSessionBlockedResult = runtimeRejectedResult(
	"RUNTIME_SESSION_BLOCKED",
	"Runtime session is blocked by an unconfirmed turn",
);
const runtimeFileInputRejectedResult = runtimeRejectedResult(
	"RUNTIME_FILE_INPUT_REJECTED",
	"Runtime file input was rejected",
);
// #3373 以同一规则新增可重试的 RUNTIME_TURN_NOT_SUBMITTED：Driver 在原生提交点之前声明本次
// Turn 未提交。成员逐字段固定，阶段只允许两个固定值，retryable 固定为 true。
const runtimeTurnNotSubmittedResult = {
	additionalProperties: false,
	properties: {
		code: { const: "RUNTIME_TURN_NOT_SUBMITTED", type: "string" },
		message: { const: "Runtime turn was not submitted", type: "string" },
		outcome: { const: "rejected", type: "string" },
		reason: {
			enum: ["file_input_unavailable", "session_preparation_failed"],
			type: "string",
		},
		retryable: { const: true, type: "boolean" },
	},
	required: ["outcome", "code", "message", "reason", "retryable"],
	type: "object",
};
function runtimeRejectedResultUnions(schemas) {
	return [
		schemas?.RuntimeOperationResultV2?.anyOf,
		...[
			"RuntimeOperationResponseV3",
			"RuntimeOperationResponseV4",
			"RuntimeOperationResponseV5",
			"RuntimeOperationResponseV6",
		].map((name) => schemas?.[name]?.properties?.result?.anyOf),
	];
}
function isRuntimeSessionBlockedOpenApiAddition(previous, current) {
	return isRuntimeRejectedResultOpenApiAddition(
		previous,
		current,
		runtimeSessionBlockedResult,
	);
}
function isRuntimeFileInputRejectedOpenApiAddition(previous, current) {
	return isRuntimeRejectedResultOpenApiAddition(
		previous,
		current,
		runtimeFileInputRejectedResult,
	);
}
function isRuntimeTurnNotSubmittedOpenApiAddition(previous, current) {
	return isRuntimeRejectedResultOpenApiAddition(
		previous,
		current,
		runtimeTurnNotSubmittedResult,
	);
}
function isRuntimeRejectedResultOpenApiAddition(previous, current, member) {
	const isMember = (option) =>
		option?.properties?.code?.const === member.properties.code.const;
	// 先在原文档上判断，避免对无关的大文档做整体复制。
	if (
		!runtimeRejectedResultUnions(current.components?.schemas).some(
			(union) => Array.isArray(union) && union.some(isMember),
		)
	)
		return false;
	const normalized = structuredClone(current);
	const previousUnions = runtimeRejectedResultUnions(
		previous.components?.schemas,
	);
	const currentUnions = runtimeRejectedResultUnions(
		normalized.components?.schemas,
	);
	let changed = false;
	for (const [index, union] of currentUnions.entries()) {
		if (!Array.isArray(union)) continue;
		const added = union.filter(isMember);
		if (added.length === 0) continue;
		const before = previousUnions[index];
		if (
			added.length !== 1 ||
			!sameValue(added[0], member) ||
			!Array.isArray(before) ||
			before.some(isMember)
		)
			return false;
		union.splice(union.indexOf(added[0]), 1);
		changed = true;
	}
	return changed && sameValue(previous, normalized);
}

// #504 adds versioned management routes. Preserve the published audit contract
// exactly and admit only this immutable addition, as for Runtime recovery above.
function withoutAgentOwnerScope(operation) {
	const normalized = structuredClone(operation);
	if (Array.isArray(normalized?.parameters)) {
		normalized.parameters = normalized.parameters.filter(
			(parameter) =>
				!(parameter?.in === "query" && parameter?.name === "scope"),
		);
	}
	return normalized;
}

// The owner projection is an optional, server-authorized narrowing of the
// existing Agent list. It does not change the default visible-Agent contract.
function isAgentOwnerScopeOpenApiAddition(previous, current) {
	const path = "/api/v2/agents";
	const previousOperation = previous.paths?.[path]?.get;
	const currentOperation = current.paths?.[path]?.get;
	if (!previousOperation || !currentOperation) return false;
	const addedParameters = (currentOperation.parameters ?? []).filter(
		(parameter) =>
			!(previousOperation.parameters ?? []).some((previousParameter) =>
				sameValue(previousParameter, parameter),
			),
	);
	if (
		addedParameters.length !== 1 ||
		!sameValue(addedParameters[0], {
			in: "query",
			name: "scope",
			schema: { const: "owner", type: "string" },
		})
	)
		return false;
	const normalized = structuredClone(current);
	normalized.paths[path].get = withoutAgentOwnerScope(currentOperation);
	return sameValue(previous, normalized);
}

// #1023 adds one browser administrator read; all prior guards still apply.
function isAdministratorAgentReadV2OpenApiAddition(previous, current) {
	const path = "/api/v2/admin/agents";
	if (
		previous.paths?.[path] !== undefined ||
		createHash("sha256")
			.update(JSON.stringify(current.paths?.[path] ?? null))
			.digest("hex") !==
			"eaf53701db321fee9e8323d85d6b77d68043e95d12c6f1f36fe3c10dd0c7bfb8"
	)
		return false;
	const normalized = structuredClone(current);
	delete normalized.paths[path];
	return findBreakingChanges(previous, normalized).length === 0;
}

// #1059 admits only browser personal issuance/revocation. Preserve all old bytes.
function isPersonalApiCredentialV2OpenApiAddition(previous, current) {
	const paths = [
		"/api/v2/me/api-credentials",
		"/api/v2/me/api-credentials/{credentialId}",
	];
	const schemas = [
		"PersonalApiCredentialIssueRequestV1",
		"PersonalApiCredentialIssueResponseV1",
		"PersonalApiCredentialMetadataV1",
		"PersonalApiCredentialRevokeResponseV1",
	];
	if (
		paths.some((path) => previous.paths?.[path] !== undefined) ||
		schemas.some((name) => previous.components?.schemas?.[name] !== undefined)
	)
		return false;
	const security = {
		PlatformSession: current.components?.securitySchemes?.PlatformSession,
	};
	for (const [name, definition] of Object.entries(security)) {
		const existing = previous.components?.securitySchemes?.[name];
		if (existing !== undefined && !sameValue(existing, definition))
			return false;
	}
	const addition = {
		paths: Object.fromEntries(
			paths.map((path) => [path, current.paths?.[path]]),
		),
		schemas: Object.fromEntries(
			schemas.map((name) => [name, current.components?.schemas?.[name]]),
		),
		security,
	};
	if (
		createHash("sha256").update(JSON.stringify(addition)).digest("hex") !==
		"fb689d0afa1624783e81bbb18aa1d48d4c8ab4045787f6cb101801e9cefed2c7"
	)
		return false;
	const normalized = structuredClone(current);
	for (const path of paths) delete normalized.paths[path];
	for (const name of schemas) delete normalized.components.schemas[name];
	for (const name of Object.keys(security)) {
		if (previous.components?.securitySchemes?.[name] === undefined) {
			delete normalized.components.securitySchemes[name];
		}
	}
	if (
		Object.keys(normalized.components.securitySchemes).length === 0 &&
		previous.components?.securitySchemes === undefined
	) {
		delete normalized.components.securitySchemes;
	}
	return sameValue(previous, normalized);
}

// #1167 admits only the reviewed self-registration POST and metadata schemas.
function isApplicationRegistrationV2OpenApiAddition(previous, current) {
	const path = "/api/v2/applications";
	const schemas = [
		"ApplicationMetadataV1",
		"ApplicationRegistrationRequestV1",
		"ApplicationRegistrationResponseV1",
	];
	if (
		previous.paths?.[path] !== undefined ||
		schemas.some((name) => previous.components?.schemas?.[name] !== undefined)
	)
		return false;
	const addition = {
		path: current.paths?.[path],
		schemas: Object.fromEntries(
			schemas.map((name) => [name, current.components?.schemas?.[name]]),
		),
	};
	if (
		createHash("sha256").update(JSON.stringify(addition)).digest("hex") !==
		"b691f8eaca8307dda272c5bc772f4614dae62b54f16dcc3e08b661a98db5b720"
	)
		return false;
	const normalized = structuredClone(current);
	delete normalized.paths[path];
	for (const name of schemas) delete normalized.components.schemas[name];
	return sameValue(previous, normalized);
}

// #1219 admits the exact disable command while preserving every prior contract.
function isOwnApplicationDisableV2OpenApiAddition(previous, current) {
	const path = "/api/v2/applications/{applicationId}";
	const schema = "ApplicationDisableRequestV1";
	if (
		!previous.paths?.[path] ||
		previous.paths[path].patch !== undefined ||
		previous.components?.schemas?.[schema] !== undefined
	)
		return false;
	const addition = {
		patch: current.paths?.[path]?.patch,
		schema: current.components?.schemas?.[schema],
	};
	if (
		createHash("sha256").update(JSON.stringify(addition)).digest("hex") !==
		"6ef266859d48ccbac5c7ef73c943f8d95bf3e9dea4c58c99922fbc173d17a5ca"
	)
		return false;
	const normalized = structuredClone(current);
	delete normalized.paths[path].patch;
	delete normalized.components.schemas[schema];
	return sameValue(previous, normalized);
}

// #4283 admits only the application availability V2 target, the V5 Owner
// configuration request beside V2 on the same route, and the Owner-only
// availability read. V2 keeps its people-only wire meaning (Spec §9.2.2).
function isApplicationAvailabilityV2OpenApiAddition(previous, current) {
	const configuration = "/api/v2/agents/{agentId}/configuration";
	const read = "/api/v2/agents/{agentId}/configuration/availability";
	const schemas = [
		"AvailabilityTargetV2",
		"AgentConfigurationUpdateRequestV5",
		"AgentAvailabilityProjectionV1",
	];
	const previousPut = previous.paths?.[configuration]?.put;
	const currentPut = current.paths?.[configuration]?.put;
	if (
		!previousPut ||
		!currentPut ||
		previousPut.description !== undefined ||
		previous.paths?.[read] !== undefined ||
		schemas.some((name) => previous.components?.schemas?.[name] !== undefined)
	)
		return false;
	const addition = {
		description: currentPut.description,
		requestBody: currentPut.requestBody,
		read: current.paths?.[read],
		schemas: Object.fromEntries(
			schemas.map((name) => [name, current.components?.schemas?.[name]]),
		),
	};
	// Generated and committed artifacts order keys differently.
	if (
		![
			"97c11c5197cd5841b942839d3819078748b8c19bb7f4a5558471da80470f513e",
			"ed6aaf001934bae12c092371419bc70dce39246487ab9fecfc0420155844c0b9",
		].includes(
			createHash("sha256").update(JSON.stringify(addition)).digest("hex"),
		)
	)
		return false;
	const normalized = structuredClone(current);
	delete normalized.paths[read];
	delete normalized.paths[configuration].put.description;
	normalized.paths[configuration].put.requestBody = structuredClone(
		previousPut.requestBody,
	);
	for (const name of schemas) delete normalized.components.schemas[name];
	return findBreakingChanges(previous, normalized).length === 0;
}

// #1166 admits only the reviewed own-application metadata GET.
function isOwnApplicationMetadataV2OpenApiAddition(previous, current) {
	const path = "/api/v2/applications/{applicationId}";
	if (previous.paths?.[path] !== undefined) return false;
	if (
		createHash("sha256")
			.update(JSON.stringify(current.paths?.[path] ?? null))
			.digest("hex") !==
		"a555914e670700aad94d9ad8b2c3263a9cd8abe14f342dc93a0a74bf21107275"
	)
		return false;
	const normalized = structuredClone(current);
	delete normalized.paths[path];
	return sameValue(previous, normalized);
}

// #1233 admits only the application credential material grant metadata routes.
function isApplicationMaterialGrantV2OpenApiAddition(previous, current) {
	const paths = [
		"/api/v2/applications/{applicationId}/material-grant",
		"/api/v2/applications/{applicationId}/material-grant/{principalType}/{principalId}",
	];
	if (paths.some((path) => previous.paths?.[path] !== undefined)) return false;
	const addition = {
		paths: Object.fromEntries(
			paths.map((path) => [path, current.paths?.[path]]),
		),
	};
	if (
		![
			"6bf8b1cd3ef226b56b1669dd3b2cc359a8e2384c5fe30aa67f9cc06d91d81aae",
			"acdf227e2129f2fc1d8d862d8101cc79825d1a8bf87638e4cdae7196b77be70d",
		].includes(
			createHash("sha256").update(JSON.stringify(addition)).digest("hex"),
		)
	)
		return false;
	const normalized = structuredClone(current);
	for (const path of paths) delete normalized.paths[path];
	return findBreakingChanges(previous, normalized).length === 0;
}

// #3218 adds only a fixed optional classification on existing tool facts.
// Receivers deploy first; absent historical facts keep their intent-first meaning.
function isLocalToolBoundaryOpenApiAddition(previous, current) {
	const normalized = structuredClone(current);
	let additions = 0;
	let invalid = false;
	const visit = (old, node) => {
		if (!node || typeof node !== "object") return;
		if (
			node.properties?.executionBoundary !== undefined &&
			old?.properties?.executionBoundary === undefined
		) {
			if (
				node.properties?.kind?.const !== "tool" ||
				!node.properties?.operationRef ||
				!node.properties?.attemptRef ||
				!node.properties?.toolId ||
				!node.properties?.phase ||
				node.properties.executionBoundary.type !== "string" ||
				node.properties.executionBoundary.const !== "sandbox-local" ||
				Object.keys(node.properties.executionBoundary).length !== 2 ||
				node.required?.includes("executionBoundary")
			)
				invalid = true;
			else {
				delete node.properties.executionBoundary;
				additions++;
			}
		}
		for (const [key, value] of Object.entries(node)) visit(old?.[key], value);
	};
	visit(previous, normalized);
	return !invalid && additions > 0 && sameValue(previous, normalized);
}

// Normalize only the newly published portion for its pre-#3218 pinned digest.
// Whole-document comparisons still retain every previously published marker.
function stripLocalToolBoundaryFromHistoricalAddition(value) {
	const normalized = structuredClone(value);
	const visit = (node) => {
		if (!node || typeof node !== "object") return;
		const boundary = node.properties?.executionBoundary;
		if (
			node.properties?.kind?.const === "tool" &&
			node.properties?.operationRef &&
			node.properties?.attemptRef &&
			node.properties?.toolId &&
			node.properties?.phase &&
			boundary?.type === "string" &&
			boundary.const === "sandbox-local" &&
			Object.keys(boundary).length === 2 &&
			!node.required?.includes("executionBoundary")
		)
			delete node.properties.executionBoundary;
		for (const entry of Object.values(node)) visit(entry);
	};
	visit(normalized);
	return normalized;
}

// Browser operation binding is an additive optional field on existing operation facts.
function stripRuntimeBrowserOperationFacts(value) {
	const normalized = normalizeRuntimeConnectionAssociationOpenApiAddition(
		structuredClone(value),
	);
	const visit = (node) => {
		if (!node || typeof node !== "object") return;
		if (Array.isArray(node)) {
			node.forEach((entry) => {
				visit(entry);
			});
			return;
		}
		if (
			node.properties?.kind?.const === "tool" &&
			node.properties?.operationRef !== undefined &&
			node.properties?.attemptRef !== undefined &&
			node.properties?.phase !== undefined &&
			node.properties?.toolId !== undefined
		)
			delete node.properties.browser;
		Object.values(node).forEach((entry) => {
			visit(entry);
		});
	};
	const schemas = normalized.components?.schemas ?? normalized.schemas ?? {};
	for (const name of [
		"RuntimeOperationFactV2",
		"ExecutionOperationEventV2",
		"ScopedPlatformAuditProjectionV1",
		"TaskSseMessageV1",
		"TaskProjectionV1",
		"PersistedConversationEventV2",
	])
		visit(schemas[name]);
	return normalized;
}

// #1862 adds only optional Browser binding metadata to existing operation
// facts; old Runtime/API consumers can ignore the absent property.
function isRuntimeBrowserOperationFactOpenApiAddition(previous, current) {
	const normalized = stripRuntimeBrowserOperationFacts(current);
	const currentBinding =
		normalized.components?.schemas?.RuntimeBrowserActionBindingV1;
	const previousBinding =
		previous.components?.schemas?.RuntimeBrowserActionBindingV1;
	if (currentBinding !== undefined && previousBinding === undefined)
		delete normalized.components.schemas.RuntimeBrowserActionBindingV1;
	if (sameValue(previous, current)) return false;
	return sameValue(previous, normalized);
}

// #2199 permits only the exact optional identity fields added to an existing
// Browser action binding. Existing fields and unrelated schemas stay strict.
function isRuntimeBrowserWorkloadIdentityOpenApiAddition(previous, current) {
	const normalized = structuredClone(current);
	const fields = {
		workloadRevision: {
			exclusiveMinimum: 0,
			maximum: Number.MAX_SAFE_INTEGER,
			type: "integer",
		},
		imageDigest: {
			pattern: "^(?:[^@\\s]+@)?sha256:[0-9a-f]{64}$",
			type: "string",
		},
	};
	const visit = (before, after) => {
		if (
			!before ||
			!after ||
			typeof before !== "object" ||
			typeof after !== "object"
		)
			return;
		const oldProperties = before.properties;
		const newProperties = after.properties;
		if (
			[
				"actionId",
				"capabilityVersion",
				"pageRevision",
				"sessionGeneration",
				"resourceFence",
				"sideEffect",
			].every(
				(field) =>
					oldProperties?.[field] !== undefined &&
					newProperties?.[field] !== undefined,
			)
		) {
			for (const [field, schema] of Object.entries(fields)) {
				if (
					oldProperties[field] === undefined &&
					sameValue(newProperties[field], schema) &&
					!after.required?.includes(field)
				)
					delete newProperties[field];
			}
		}
		for (const [key, value] of Object.entries(before)) visit(value, after[key]);
	};
	visit(previous, normalized);
	return !sameValue(previous, current) && sameValue(previous, normalized);
}

// #482 C admits only the frozen three Task HTTP paths and six closed schemas.
function isTaskHttpV1OpenApiAddition(previous, current) {
	const paths = [
		"/api/v1/agents/{agentId}/tasks",
		"/api/v1/conversations/{conversationId}/tasks/{executionId}",
		"/api/v1/conversations/{conversationId}/tasks/{executionId}/cancel",
	];
	const schemas = [
		"SubmitTaskRequestV1",
		"TaskAcceptedV1",
		"TaskProjectionV1",
		"TaskStatusEventV1",
		"CancelTaskRequestV1",
		"TaskCancellationV1",
	];
	if (
		paths.some((path) => previous.paths?.[path] !== undefined) ||
		schemas.some((name) => previous.components?.schemas?.[name] !== undefined)
	)
		return false;
	const addition = stripRuntimeOperationIdentity(
		stripRuntimeBrowserOperationFacts({
			paths: Object.fromEntries(
				paths.map((path) => [path, current.paths?.[path]]),
			),
			schemas: Object.fromEntries(
				schemas.map((name) => [name, current.components?.schemas?.[name]]),
			),
			security: {
				platformApiCredential:
					current.components?.securitySchemes?.platformApiCredential,
			},
		}),
	);
	if (
		createHash("sha256")
			.update(
				JSON.stringify(stripLocalToolBoundaryFromHistoricalAddition(addition)),
			)
			.digest("hex") !==
		"062938f470294f68ec205f6e2007fa01a6306c40e3a59fe2195b8cad9e580a48"
	)
		return false;
	const normalized = stripRuntimeOperationIdentity(
		stripRuntimeBrowserOperationFacts(current),
	);
	for (const path of paths) delete normalized.paths[path];
	for (const name of schemas) delete normalized.components.schemas[name];
	if (
		previous.components?.securitySchemes?.platformApiCredential === undefined
	) {
		delete normalized.components.securitySchemes.platformApiCredential;
		if (
			Object.keys(normalized.components.securitySchemes).length === 0 &&
			previous.components?.securitySchemes === undefined
		)
			delete normalized.components.securitySchemes;
	}
	return sameValue(
		stripRuntimeOperationIdentity(stripRuntimeBrowserOperationFacts(previous)),
		normalized,
	);
}

// #482 follow-up permits only the execution-scoped Task SSE path/schema.
function isTaskHttpV1SseOpenApiAddition(previous, current) {
	const path =
		"/api/v1/conversations/{conversationId}/tasks/{executionId}/events";
	const schema = "TaskSseMessageV1";
	if (
		previous.paths?.[path] !== undefined ||
		previous.components?.schemas?.[schema] !== undefined
	)
		return false;
	const addition = stripRuntimeOperationIdentity(
		stripRuntimeBrowserOperationFacts({
			paths: { [path]: current.paths?.[path] },
			schemas: { [schema]: current.components?.schemas?.[schema] },
		}),
	);
	if (
		createHash("sha256").update(JSON.stringify(addition)).digest("hex") !==
		"6326d5f83b123da8233ac85fb694a1362d64ee5c4747618b37acba8759721167"
	)
		return false;
	const normalized = stripRuntimeOperationIdentity(
		stripRuntimeBrowserOperationFacts(current),
	);
	delete normalized.paths[path];
	delete normalized.components.schemas[schema];
	return (
		findBreakingChanges(
			stripRuntimeOperationIdentity(
				stripRuntimeBrowserOperationFacts(previous),
			),
			normalized,
		).length === 0
	);
}

// #1277 permits only the reviewed issuer operation; all previous contracts remain exact.
function isApplicationCredentialIssuerV2OpenApiAddition(previous, current) {
	const path = "/api/v2/applications/{applicationId}/credentials";
	if (previous.paths?.[path] !== undefined) return false;
	if (
		createHash("sha256")
			.update(JSON.stringify(current.paths?.[path] ?? null))
			.digest("hex") !==
		"6051aa1324b7504c92636d95c5d0d3bdfd1103560a502d5f81289cf959826ab4"
	)
		return false;
	const normalized = structuredClone(current);
	delete normalized.paths[path];
	return sameValue(previous, normalized);
}

// #3611 adds only bounded application credential metadata and targeted revocation.
function isApplicationCredentialGovernanceV2OpenApiAddition(previous, current) {
	const path = "/api/v2/applications/{applicationId}/credentials";
	const revokePath = `${path}/{credentialId}`;
	if (
		!previous.paths?.[path] ||
		previous.paths[path].get !== undefined ||
		previous.paths?.[revokePath] !== undefined
	)
		return false;
	const addition = {
		get: current.paths?.[path]?.get,
		revoke: current.paths?.[revokePath],
	};
	if (
		createHash("sha256").update(JSON.stringify(addition)).digest("hex") !==
		"5f9eb6faf3b8f7ffea88bf95d3ae6a265e003bd098734920f061bfef08a36473"
	)
		return false;
	const normalized = structuredClone(current);
	delete normalized.paths[path].get;
	delete normalized.paths[revokePath];
	return sameValue(previous, normalized);
}

function isAgentLifecycleV2OpenApiAddition(previous, current) {
	const paths = [
		"/api/v2/admin/agent-applications",
		"/api/v2/admin/agent-applications/{applicationId}/decision",
		"/api/v2/agent-applications",
		"/api/v2/agent-applications/{applicationId}",
		"/api/v2/agent-applications/{applicationId}/withdraw",
		"/api/v2/agents",
		"/api/v2/agents/{agentId}",
		"/api/v2/agents/{agentId}/configuration",
		"/api/v2/agents/{agentId}/lifecycle",
	];
	const schemas = [
		"AgentApplicationCreateRequestV2",
		"AgentApplicationProjectionV2",
		"AgentApplicationUpdateRequestV2",
		"AgentConfigurationProjectionV2",
		"AgentConfigurationUpdateRequestV2",
		"AgentLifecycleCommandRequestV1",
		"AgentProjectionV2",
		"ApprovalDecisionRequestV1",
	];
	if (
		paths.some((path) => previous.paths?.[path] !== undefined) ||
		schemas.some((name) => previous.components?.schemas?.[name] !== undefined)
	)
		return false;
	const normalizedAgentsPath = withoutAgentOwnerScope(
		current.paths["/api/v2/agents"]?.get,
	);
	const normalized = structuredClone(current);
	// The original lifecycle addition predates the manifest command. Keep its
	// historical hash stable when the previous fixture has no lifecycle schema.
	const lifecycleSchema =
		normalized.components?.schemas?.AgentLifecycleCommandRequestV1;
	if (lifecycleSchema?.oneOf) {
		lifecycleSchema.oneOf = lifecycleSchema.oneOf.filter(
			(option) =>
				option?.properties?.command?.const !== "upgrade_custom_manifest",
		);
	}
	// #2618 adds an additive accepted envelope to the existing lifecycle 202
	// response. Keep the original #2618 lifecycle addition hash stable while
	// allowing this later response branch to be reviewed independently.
	const acceptedResponseName = "AgentApiLifecycleAcceptedResponseV1";
	if (
		previous.components?.schemas?.[acceptedResponseName] === undefined &&
		normalized.components?.schemas?.[acceptedResponseName] !== undefined
	) {
		const responseSchema =
			normalized.paths?.["/api/v2/agents/{agentId}/lifecycle"]?.post
				?.responses?.["202"]?.content?.["application/json"]?.schema;
		if (Array.isArray(responseSchema?.anyOf)) {
			const filtered = responseSchema.anyOf.filter(
				(option) =>
					option?.$ref !==
					"#/components/schemas/AgentApiLifecycleAcceptedResponseV1",
			);
			if (filtered.length === 1)
				normalized.paths["/api/v2/agents/{agentId}/lifecycle"].post.responses[
					"202"
				].content["application/json"].schema = filtered[0];
			else responseSchema.anyOf = filtered;
		} else return false;
		delete normalized.components.schemas[acceptedResponseName];
	}
	const addition = {
		paths: Object.fromEntries(
			paths.map((path) => [
				path,
				path === "/api/v2/agents"
					? { ...normalized.paths?.[path], get: normalizedAgentsPath }
					: normalized.paths?.[path],
			]),
		),
		schemas: Object.fromEntries(
			schemas.map((name) => [name, normalized.components?.schemas?.[name]]),
		),
	};
	if (
		createHash("sha256").update(JSON.stringify(addition)).digest("hex") !==
		"75bcba81cd9d5ab09407ea0ad48f23bc086bb9d9545f25796a0e1fce737a8a58"
	) {
		return false;
	}
	for (const path of paths) delete normalized.paths[path];
	for (const name of schemas) delete normalized.components.schemas[name];
	return sameValue(previous, normalized);
}

// Adds the manifest-only custom Agent lifecycle command. Keep this additive:
// the existing image command and all other lifecycle variants must remain
// byte-for-byte compatible with the previous schema.
function isCustomManifestLifecycleCommandOpenApiAddition(previous, current) {
	const name = "AgentLifecycleCommandRequestV1";
	const previousSchema = previous.components?.schemas?.[name];
	const currentSchema = current.components?.schemas?.[name];
	if (!previousSchema || !currentSchema) return false;
	const branch = currentSchema.oneOf?.find(
		(option) =>
			option?.properties?.command?.const === "upgrade_custom_manifest",
	);
	if (
		!branch ||
		previousSchema.oneOf?.some(
			(option) =>
				option?.properties?.command?.const === "upgrade_custom_manifest",
		) ||
		createHash("sha256").update(JSON.stringify(branch)).digest("hex") !==
			"4bf149881b4e6581445ef7a8f8bdeb8d39fc18b3c84a02306f73621e311a0d78"
	)
		return false;
	const normalized = structuredClone(current);
	normalized.components.schemas[name].oneOf = normalized.components.schemas[
		name
	].oneOf.filter(
		(option) =>
			option?.properties?.command?.const !== "upgrade_custom_manifest",
	);
	return sameValue(previous, normalized);
}

// #2618 adds a disjoint accepted envelope to the existing lifecycle 202
// response. It does not narrow the existing AgentProjectionV2 response.
function isAgentLifecycleAcceptedResponseOpenApiAddition(previous, current) {
	const name = "AgentApiLifecycleAcceptedResponseV1";
	const path = "/api/v2/agents/{agentId}/lifecycle";
	const before =
		previous.paths?.[path]?.post?.responses?.["202"]?.content?.[
			"application/json"
		]?.schema;
	const after =
		current.paths?.[path]?.post?.responses?.["202"]?.content?.[
			"application/json"
		]?.schema;
	if (
		previous.components?.schemas?.[name] !== undefined ||
		current.components?.schemas?.[name] === undefined ||
		!Array.isArray(after?.anyOf) ||
		!sameValue(after.anyOf[0], {
			$ref: "#/components/schemas/AgentProjectionV2",
		}) ||
		!sameValue(after.anyOf[1], { $ref: `#/components/schemas/${name}` })
	)
		return false;
	const normalized = structuredClone(current);
	delete normalized.components.schemas[name];
	normalized.paths[path].post.responses["202"].content[
		"application/json"
	].schema = before;
	return sameValue(previous, normalized);
}

// V3 adds two projections and its own GET. Every previous path and schema still has to match.
function isTemplateBrowserReleaseDirectoryAddition(previous, current) {
	const path = "/api/v3/deployment/configuration";
	const names = [
		"DeploymentConfigurationProjectionV3",
		"DeploymentTemplateBrowserV1",
	];
	if (
		previous.paths?.[path] !== undefined ||
		names.some((name) => previous.components?.schemas?.[name] !== undefined)
	)
		return false;
	const addition = {
		paths: { [path]: current.paths?.[path] },
		schemas: Object.fromEntries(
			names.map((name) => [name, current.components?.schemas?.[name]]),
		),
	};
	if (
		createHash("sha256").update(JSON.stringify(addition)).digest("hex") !==
		"10e98dac8ce081c4b6fb44d8b572fed35717ee465920cf12463a5ef11f663aa0"
	)
		return false;
	const normalized = structuredClone(current);
	delete normalized.paths[path];
	for (const name of names) delete normalized.components.schemas[name];
	return sameValue(previous, normalized);
}

function normalizeTemplateBrowserReleaseDirectoryAddition(previous, current) {
	const path = "/api/v3/deployment/configuration";
	const names = [
		"DeploymentConfigurationProjectionV3",
		"DeploymentTemplateBrowserV1",
	];
	if (
		previous.paths?.[path] === undefined &&
		current.paths?.[path] !== undefined &&
		names.every((name) =>
			sameValue(
				previous.components?.schemas?.[name],
				current.components?.schemas?.[name],
			),
		) &&
		createHash("sha256")
			.update(JSON.stringify(current.paths[path]))
			.digest("hex") ===
			"88512782a4a9e3bedddcfad344563a96bdc315163a01a4420887c3256e3c5af7"
	) {
		const normalized = structuredClone(current);
		delete normalized.paths[path];
		const previousSchema = previous.components?.schemas?.[names[0]];
		const normalizedSchema = normalized.components?.schemas?.[names[0]];
		for (const property of [
			"multiServiceResourceCap",
			"multiServiceResourceDefaultProfileRef",
			"multiServiceResourceProfiles",
			"multiServiceResourceProfilesSource",
		]) {
			if (
				previousSchema?.properties?.[property] === undefined &&
				normalizedSchema?.properties?.[property] !== undefined
			)
				delete normalizedSchema.properties[property];
		}
		return normalized;
	}
	if (
		previous.paths?.[path] !== undefined ||
		names.some((name) => previous.components?.schemas?.[name] !== undefined) ||
		current.paths?.[path] === undefined ||
		names.some((name) => current.components?.schemas?.[name] === undefined)
	)
		return current;
	const addition = {
		paths: { [path]: current.paths[path] },
		schemas: Object.fromEntries(
			names.map((name) => [name, current.components.schemas[name]]),
		),
	};
	if (
		createHash("sha256").update(JSON.stringify(addition)).digest("hex") !==
		"10e98dac8ce081c4b6fb44d8b572fed35717ee465920cf12463a5ef11f663aa0"
	)
		return current;
	const normalized = structuredClone(current);
	delete normalized.paths[path];
	for (const name of names) delete normalized.components.schemas[name];
	return normalized;
}

// #796 exposes deployment-owned, credential-free choices to the Web client.
function isDeploymentConfigurationV2OpenApiAddition(previous, current) {
	const path = "/api/v2/deployment/configuration";
	const schemas = [
		"DeploymentConfigurationProjectionV2",
		"DeploymentConfigurationStatusV2",
		"DeploymentModelCatalogProjectionV2",
		"DeploymentModelEndpointProjectionV2",
		"DeploymentModelProjectionV2",
		"DeploymentTemplateProjectionV2",
	];
	if (
		previous.paths?.[path] !== undefined ||
		schemas.some((name) => previous.components?.schemas?.[name] !== undefined)
	)
		return false;
	const addition = {
		paths: { [path]: current.paths?.[path] },
		schemas: Object.fromEntries(
			schemas.map((name) => [name, current.components?.schemas?.[name]]),
		),
	};
	if (
		createHash("sha256").update(JSON.stringify(addition)).digest("hex") !==
		"488d119343f8fec88d022b85688e1661619dc4bf9e74839bf171d8b6de817f20"
	)
		return false;
	const normalized = structuredClone(current);
	delete normalized.paths[path];
	for (const name of schemas) delete normalized.components.schemas[name];
	return (
		sameValue(previous, normalized) ||
		isAgentLifecycleV2OpenApiAddition(previous, normalized)
	);
}

// #2396 adds deployment-owned multi-service profile summaries and caps.
function isMultiServiceResourceProfileOpenApiAddition(previous, current) {
	const normalized = structuredClone(current);
	let changed = false;
	const schemas = normalized.components?.schemas ?? {};
	for (const [name, schema] of Object.entries(schemas)) {
		const previousSchema = previous.components?.schemas?.[name];
		if (
			schema?.properties?.services !== undefined &&
			previousSchema?.properties?.services === undefined
		) {
			delete schema.properties.services;
			changed = true;
		}
		for (const property of [
			"multiServiceResourceCap",
			"multiServiceResourceDefaultProfileRef",
			"multiServiceResourceProfiles",
			"multiServiceResourceProfilesSource",
		]) {
			if (
				schema?.properties?.[property] !== undefined &&
				previousSchema?.properties?.[property] === undefined
			) {
				delete schema.properties[property];
				changed = true;
			}
		}
	}
	return (
		changed &&
		(sameValue(previous, normalized) ||
			isAgentLifecycleV2OpenApiAddition(previous, normalized) ||
			isDeploymentConfigurationV2OpenApiAddition(previous, normalized))
	);
}

// #1765 adds the reviewed V4 Worker/File Authority request schema without
// changing any previously published file path or schema.
function isRuntimeFileExchangeOpenApiAddition(previous, current) {
	const name = "RuntimeFileExchangeRequestV1";
	const path = "/internal/v1/files/runtime-exchange";
	const schemaAdded =
		previous.components?.schemas?.[name] === undefined &&
		current.components?.schemas?.[name] !== undefined;
	const pathAdded =
		previous.paths?.[path] === undefined && current.paths?.[path] !== undefined;
	if (
		(!schemaAdded && !pathAdded) ||
		(current.components?.schemas?.[name] === undefined && pathAdded)
	)
		return false;
	const addition = {
		...(pathAdded ? { paths: { [path]: current.paths[path] } } : {}),
		...(schemaAdded
			? { schemas: { [name]: current.components.schemas[name] } }
			: {}),
	};
	const expectedHash =
		schemaAdded && pathAdded
			? "738d5a4d3d62fafdd3ee8ef4f3a01d176549493b6911efa6bf95840187dd9c07"
			: schemaAdded
				? "fddfd2571c71fbf998f3da7edbd75b5d021f9d57e02028e5ab48e8f7e3e94168"
				: "03fadb80928e35acc47d14df7ae75b2a3423f8d9b3df79085935d629b0029d42";
	if (
		createHash("sha256").update(JSON.stringify(addition)).digest("hex") !==
		expectedHash
	)
		return false;
	const normalized = structuredClone(current);
	if (pathAdded) delete normalized.paths[path];
	if (schemaAdded) delete normalized.components.schemas[name];
	return sameValue(previous, normalized);
}

// #2968 adds the reviewed V2 runtime file exchange request (the original
// signed V4 Execution Grant) next to the unchanged V1 wire. Only the
// runtime-exchange request body may switch to the versioned envelope.
function isRuntimeFileExchangeV2OpenApiAddition(previous, current) {
	const path = "/internal/v1/files/runtime-exchange";
	const names = ["RuntimeFileExchangeRequest", "RuntimeFileExchangeRequestV2"];
	const currentSchemas = current.components?.schemas;
	if (
		!currentSchemas ||
		names.some(
			(name) =>
				typeof currentSchemas[name] !== "object" ||
				previous.components?.schemas?.[name] !== undefined,
		)
	)
		return false;
	const addition = {
		schemas: Object.fromEntries(
			names.map((name) => [name, currentSchemas[name]]),
		),
		...(current.paths?.[path] === undefined
			? {}
			: { paths: { [path]: current.paths[path] } }),
	};
	const expectedHash =
		current.paths?.[path] === undefined
			? "f5baceb85d1fe80355d9307c10c269c5ad6a7782cd5471f3bcbc572d47b8f8b4"
			: "8f1feb2d1aa64ea424f2855b27b4bbb85e814ebb87d7fd75c269b79c0f6731e7";
	if (
		createHash("sha256").update(JSON.stringify(addition)).digest("hex") !==
		expectedHash
	)
		return false;
	const normalized = structuredClone(current);
	for (const name of names) delete normalized.components.schemas[name];
	// The files document previously published the V1 request body at this path;
	// otherwise the path itself is the reviewed addition.
	if (previous.paths?.[path] !== undefined) {
		if (normalized.paths?.[path])
			normalized.paths[path] = structuredClone(previous.paths[path]);
	} else {
		delete normalized.paths?.[path];
	}
	return sameValue(previous, normalized);
}

// #4989 adds only the protected workspace checkpoint operations.
function isWorkspaceCheckpointFileOpenApiAddition(previous, current) {
	const root =
		"/internal/v1/files/conversations/{conversationId}/checkpoints/{purpose}";
	const paths = [root, `${root}/parts/{part}`, `${root}/confirm`];
	if (
		paths.some(
			(path) =>
				previous.paths?.[path] !== undefined ||
				current.paths?.[path] === undefined,
		)
	)
		return false;
	const scheme = "WorkspaceCheckpointBearer";
	if (previous.components?.securitySchemes?.[scheme] !== undefined)
		return false;
	const added = {
		paths: Object.fromEntries(paths.map((path) => [path, current.paths[path]])),
		scheme: current.components?.securitySchemes?.[scheme],
	};
	if (
		createHash("sha256").update(JSON.stringify(added)).digest("hex") !==
		"b8c4ca02944399bcc5d6420836a7fd56e4107f2a44371da689c8b8b6a0cdfea4"
	)
		return false;
	const normalized = structuredClone(current);
	for (const path of paths) delete normalized.paths[path];
	delete normalized.components.securitySchemes[scheme];
	if (
		!Object.keys(normalized.components.securitySchemes).length &&
		previous.components?.securitySchemes === undefined
	)
		delete normalized.components.securitySchemes;
	return sameValue(previous, normalized);
}

// Only the reviewed #442 additive file surface may differ; every old contract remains exact.
function isFileAuthorityOpenApiAddition(previous, current) {
	const paths = [
		"/api/v1/conversations/{conversationId}/files",
		"/api/v1/conversations/{conversationId}/files/limits",
		"/api/v1/conversations/{conversationId}/files/{fileId}/access",
		"/api/v1/conversations/{conversationId}/files/{fileId}/complete",
		"/api/v1/conversations/{conversationId}/files/{fileId}/content",
	];
	const names = [
		"FileAccessClaimsV1",
		"FileAccessGrantV1",
		"FileAccessRequestV1",
		"FileAccessResponseV1",
		"FileCompleteRequestV1",
		"FileDescriptorV1",
		"FileExchangeRequestV1",
		"FileIntentRequestV1",
		"FileLimitsV1",
		"FileProjectionV1",
	];
	const schemas = current.components?.schemas;
	const message = schemas?.MessageCommandRequestV1;
	if (
		!message ||
		previous.components?.schemas?.MessageCommandRequestV1?.properties
			?.attachments !== undefined ||
		paths.some((path) => previous.paths?.[path] !== undefined) ||
		names.some((name) => previous.components?.schemas?.[name] !== undefined)
	)
		return false;
	const addition = {
		paths: Object.fromEntries(
			paths.map((path) => [path, current.paths?.[path]]),
		),
		schemas: Object.fromEntries(names.map((name) => [name, schemas[name]])),
		attachments: message.properties?.attachments,
	};
	if (
		createHash("sha256").update(JSON.stringify(addition)).digest("hex") !==
		"95fd628301e1454552aeb6e42dbe7e0fb2bde941f781707025147af7b758f724"
	)
		return false;
	const normalized = structuredClone(current);
	for (const path of paths) delete normalized.paths[path];
	for (const name of names) delete normalized.components.schemas[name];
	delete normalized.components.schemas.MessageCommandRequestV1.properties
		.attachments;
	return sameValue(previous, normalized);
}

// #3061 adds the authoritative FileLimits declaration management surface and
// its schemas; the pinned digests admit only that reviewed shape.
function isFileLimitDeclarationOpenApiAddition(previous, current) {
	const names = [
		"FileLimitDeclarationInputV1",
		"FileLimitDeclarationProjectionV1",
		"FileLimitDeclarationResponseV1",
		"FileLimitDeclarationScopeV1",
		"FileLimitDeclarationWriteRequestV1",
	];
	const paths = [
		"/api/v2/agents/{agentId}/file-limits",
		"/api/v2/agents/{agentId}/channels/{channelId}/file-limits",
		"/api/v2/admin/deployment/file-limits",
	];
	const schemas = current.components?.schemas;
	const addedNames = names.filter((name) => schemas?.[name] !== undefined);
	const addedPaths = paths.filter(
		(path) => current.paths?.[path] !== undefined,
	);
	if (addedNames.length === 0 && addedPaths.length === 0) return false;
	if (
		addedNames.some(
			(name) => previous.components?.schemas?.[name] !== undefined,
		) ||
		addedPaths.some((path) => previous.paths?.[path] !== undefined)
	)
		return false;
	const addition = {
		paths: Object.fromEntries(
			addedPaths.map((path) => [path, current.paths?.[path]]),
		),
		schemas: Object.fromEntries(
			addedNames.map((name) => [name, schemas[name]]),
		),
	};
	const digest = createHash("sha256")
		.update(JSON.stringify(addition))
		.digest("hex");
	if (
		digest !==
			"32afdea45b7954ab460242c1bd99f01b3083be44e7f2dfb32b01ae4609d63cb9" &&
		digest !==
			"18346900c3b4bbe8d10b512d8bf28d7428bebfbed8185d15deb68e1a81b67696"
	)
		return false;
	const normalized = structuredClone(current);
	for (const name of addedNames) delete normalized.components.schemas[name];
	for (const path of addedPaths) delete normalized.paths[path];
	return sameValue(previous, normalized);
}

// #508 adds V2 operation history/SSE without altering published management/audit.
function isConversationFactsV2OpenApiAddition(previous, current) {
	const paths = [
		"/api/v2/conversations/{conversationId}",
		"/api/v2/conversations/{conversationId}/events",
		"/api/v2/conversations/{conversationId}/executions/{executionId}",
	];
	const schemas = [
		"AuthorizationRevokedSignalV1",
		"ConversationDetailProjectionV2",
		"ConversationSseMessageV1",
		"ConversationSseMessageV2",
		"ExecutionDetailProjectionV2",
		"ExecutionOperationEventV2",
		"HeartbeatSignalV1",
		"ModelSelectionFallbackEventV1",
		"PersistedConversationEventV1",
		"PersistedConversationEventV2",
		"RuntimeConnectionAssociationV1",
		"RuntimeOperationFactV2",
		"RuntimeOperationFailureV2",
		"SseEventIdV1",
		"TimelineReloadSignalV1",
	];
	if (
		paths.some((path) => previous.paths?.[path] !== undefined) ||
		schemas.some((name) => previous.components?.schemas?.[name] !== undefined)
	)
		return false;
	const addition = stripRuntimeOperationIdentity(
		stripRuntimeBrowserOperationFacts({
			paths: Object.fromEntries(
				paths.map((path) => [path, current.paths?.[path]]),
			),
			schemas: Object.fromEntries(
				schemas.map((name) => [name, current.components?.schemas?.[name]]),
			),
		}),
	);
	delete addition.schemas.BrowserHandoffEventV2;
	const persistedEvents = addition.schemas.PersistedConversationEventV2;
	if (Array.isArray(persistedEvents?.anyOf))
		persistedEvents.anyOf = persistedEvents.anyOf.filter(
			(option) =>
				option?.$ref !== "#/components/schemas/BrowserHandoffEventV2" &&
				option?.$ref !== "#/components/schemas/BrowserSideEffectEventV2" &&
				// #2908 后加的回退事件 V2 由其自身的摘要例外固定，不属于 #508 原发布。
				option?.$ref !== modelSelectionFallbackV2Ref,
		);
	// The bounded event window is a later additive field on this V2 detail;
	// keep the original #508 publication digest stable when checking the
	// historical operation-read addition.
	const detailAddition = addition.schemas.ConversationDetailProjectionV2;
	if (detailAddition?.properties?.eventWindow !== undefined) {
		const properties = { ...detailAddition.properties };
		delete properties.eventWindow;
		addition.schemas.ConversationDetailProjectionV2 = {
			...detailAddition,
			properties,
		};
	}
	const detailPath = addition.paths["/api/v2/conversations/{conversationId}"];
	if (detailPath?.get?.parameters) {
		detailPath.get.parameters = detailPath.get.parameters.filter(
			(parameter) =>
				!(parameter.in === "query" && parameter.name === "beforeCursor"),
		);
	}
	const detailResponse = detailPath?.get?.responses?.["200"];
	if (
		detailResponse?.description ===
		"Conversation messages and a bounded mixed-version event window"
	) {
		detailResponse.description =
			"Conversation messages and complete mixed-version event history";
	}
	// #1534 later added the optional Session availability; the pinned digest
	// covers the original publication. #1523 later added "updating".
	const detail = addition.schemas.ConversationDetailProjectionV2;
	if (
		isSessionAvailabilityProperty(detail?.properties?.sessionAvailability) &&
		!detail.required?.includes("sessionAvailability")
	) {
		const properties = { ...detail.properties };
		delete properties.sessionAvailability;
		addition.schemas.ConversationDetailProjectionV2 = { ...detail, properties };
	}
	const additionHash = createHash("sha256")
		.update(
			JSON.stringify(stripLocalToolBoundaryFromHistoricalAddition(addition)),
		)
		.digest("hex");
	if (
		![
			"097d6b3631a284fd8faf916f2c35a70d7c721c8bc832f3b97a96389fecfc541f",
			"a50b0094b786fa3081f65018d283964ca272f091871d89ed4af669c4927fe448",
		].includes(additionHash)
	)
		return false;
	const normalized = stripRuntimeOperationIdentity(
		stripRuntimeBrowserOperationFacts(current),
	);
	const normalizedDetailPath =
		normalized.paths["/api/v2/conversations/{conversationId}"];
	if (
		normalizedDetailPath?.get?.responses?.["200"]?.description ===
		"Conversation messages and a bounded mixed-version event window"
	)
		normalizedDetailPath.get.responses["200"].description =
			"Conversation messages and complete mixed-version event history";
	for (const path of paths) delete normalized.paths[path];
	for (const name of schemas) delete normalized.components.schemas[name];
	delete normalized.components.schemas.ConversationEventWindowV1;
	const normalizedPrevious = stripRuntimeOperationIdentity(
		stripRuntimeBrowserOperationFacts(previous),
	);
	delete normalizedPrevious.components.schemas.ConversationEventWindowV1;
	if (
		normalizedPrevious.components?.schemas?.BrowserHandoffEventV2 === undefined
	)
		delete normalized.components.schemas.BrowserHandoffEventV2;
	const factsSame = sameValue(normalizedPrevious, normalized);
	const lifecycle = isAgentLifecycleV2OpenApiAddition(
		normalizedPrevious,
		normalized,
	);
	return factsSame || lifecycle;
}

// #1812 adds only the optional bounded V2 detail window and its backward cursor.
function isConversationEventWindowOpenApiAddition(previous, current) {
	const path = "/api/v2/conversations/{conversationId}";
	const name = "ConversationDetailProjectionV2";
	const previousDetail = previous.components?.schemas?.[name];
	const currentDetail = current.components?.schemas?.[name];
	const previousParameters = previous.paths?.[path]?.get?.parameters ?? [];
	const currentParameters = current.paths?.[path]?.get?.parameters ?? [];
	const beforeCursor = currentParameters.find(
		(parameter) =>
			parameter.in === "query" && parameter.name === "beforeCursor",
	);
	if (
		previousDetail?.properties?.eventWindow !== undefined ||
		previous.components?.schemas?.ConversationEventWindowV1 !== undefined ||
		previousParameters.some(
			(parameter) =>
				parameter.in === "query" && parameter.name === "beforeCursor",
		) ||
		!currentDetail?.properties?.eventWindow ||
		currentDetail.required?.includes("eventWindow") ||
		!current.components?.schemas?.ConversationEventWindowV1 ||
		!beforeCursor
	)
		return false;
	const normalized = structuredClone(current);
	delete normalized.components.schemas.ConversationEventWindowV1;
	delete normalized.components.schemas[name].properties.eventWindow;
	if (
		normalized.paths[path].get.responses?.["200"]?.description ===
		"Conversation messages and a bounded mixed-version event window"
	)
		normalized.paths[path].get.responses["200"].description =
			"Conversation messages and complete mixed-version event history";
	normalized.paths[path].get.parameters = normalized.paths[
		path
	].get.parameters.filter(
		(parameter) =>
			!(parameter.in === "query" && parameter.name === "beforeCursor"),
	);
	return sameValue(previous, normalized);
}

// #1010 publishes the existing resource-unavailable error for V2 SSE reads.
function isConversationSseV2NotFoundAddition(previous, current) {
	const path = "/api/v2/conversations/{conversationId}/events";
	const previousResponses = previous.paths?.[path]?.get?.responses;
	const currentResponses = current.paths?.[path]?.get?.responses;
	const expected =
		previous.paths?.["/api/v2/conversations/{conversationId}"]?.get
			?.responses?.["404"];
	if (
		!previousResponses ||
		previousResponses["404"] !== undefined ||
		expected === undefined ||
		!sameValue(currentResponses?.["404"], expected)
	)
		return false;
	const normalized = structuredClone(current);
	delete normalized.paths[path].get.responses["404"];
	return sameValue(previous, normalized);
}

// #2467 adds the bounded V2 Browser handoff timeline event. V1 clients keep
// their historical event union and skip this schema-versioned event while
// advancing the durable cursor.
function isBrowserHandoffOpenApiOption(value) {
	return (
		value !== null &&
		typeof value === "object" &&
		!Array.isArray(value) &&
		((value.properties?.type?.const === "browser.handoff" &&
			value.properties?.schemaVersion?.const === 2) ||
			value.$ref === "#/components/schemas/BrowserHandoffEventV2")
	);
}

function hasBrowserHandoffOpenApiOption(value) {
	if (Array.isArray(value)) return value.some(hasBrowserHandoffOpenApiOption);
	if (value !== null && typeof value === "object")
		return (
			isBrowserHandoffOpenApiOption(value) ||
			Object.values(value).some(hasBrowserHandoffOpenApiOption)
		);
	return false;
}

function hasSelectedBrowserHandoffOpenApiOption(value) {
	return (
		value.components?.schemas?.BrowserHandoffEventV2 !== undefined ||
		[
			"PersistedConversationEventV2",
			"TaskProjectionV1",
			"TaskSseMessageV1",
		].some((name) =>
			hasBrowserHandoffOpenApiOption(value.components?.schemas?.[name]),
		)
	);
}

function stripBrowserHandoffSchemaOptions(value) {
	if (Array.isArray(value))
		return value
			.filter((item) => !isBrowserHandoffOpenApiOption(item))
			.map(stripBrowserHandoffSchemaOptions);
	if (value !== null && typeof value === "object") {
		const result = {};
		for (const [key, item] of Object.entries(value))
			result[key] = stripBrowserHandoffSchemaOptions(item);
		return result;
	}
	return value;
}

function stripBrowserHandoffOpenApiAdditions(value) {
	const normalized = structuredClone(value);
	const schemas = normalized.components?.schemas;
	for (const name of [
		"PersistedConversationEventV2",
		"TaskProjectionV1",
		"TaskSseMessageV1",
	]) {
		if (schemas?.[name] !== undefined)
			schemas[name] = stripBrowserHandoffSchemaOptions(schemas[name]);
	}
	return normalized;
}

function isBrowserHandoffEventV2Addition(previous, current) {
	const schemaName = "BrowserHandoffEventV2";
	if (
		previous.components?.schemas?.[schemaName] !== undefined ||
		hasSelectedBrowserHandoffOpenApiOption(previous) ||
		(!hasSelectedBrowserHandoffOpenApiOption(current) &&
			current.components?.schemas?.[schemaName] === undefined)
	)
		return false;
	const normalized = stripBrowserHandoffOpenApiAdditions(current);
	delete normalized.components.schemas[schemaName];
	return sameValue(previous, normalized);
}

function isBrowserSideEffectOpenApiOption(value) {
	return (
		value !== null &&
		typeof value === "object" &&
		!Array.isArray(value) &&
		((value.properties?.type?.const === "browser.side_effect" &&
			value.properties?.schemaVersion?.const === 2) ||
			value.$ref === "#/components/schemas/BrowserSideEffectEventV2")
	);
}

function stripBrowserSideEffectSchemaOptions(value) {
	if (Array.isArray(value))
		return value
			.filter((item) => !isBrowserSideEffectOpenApiOption(item))
			.map(stripBrowserSideEffectSchemaOptions);
	if (value !== null && typeof value === "object") {
		const result = {};
		for (const [key, item] of Object.entries(value))
			result[key] = stripBrowserSideEffectSchemaOptions(item);
		return result;
	}
	return value;
}

function stripBrowserSideEffectOpenApiAdditions(value) {
	const normalized = structuredClone(value);
	const schemas = normalized.components?.schemas;
	for (const name of [
		"PersistedConversationEventV2",
		"TaskProjectionV1",
		"TaskSseMessageV1",
	]) {
		if (schemas?.[name] !== undefined)
			schemas[name] = stripBrowserSideEffectSchemaOptions(schemas[name]);
	}
	return normalized;
}

function isBrowserSideEffectEventV2Addition(previous, current) {
	const schemaName = "BrowserSideEffectEventV2";
	if (
		hasSelectedBrowserSideEffectEventOpenApiOption(previous) ||
		!hasSelectedBrowserSideEffectEventOpenApiOption(current)
	)
		return false;
	const normalized = stripBrowserSideEffectOpenApiAdditions(current);
	if (normalized.components?.schemas?.[schemaName] !== undefined)
		delete normalized.components.schemas[schemaName];
	return sameValue(previous, normalized);
}

function hasSelectedBrowserSideEffectOpenApiOption(value) {
	if (Array.isArray(value))
		return value.some(hasSelectedBrowserSideEffectOpenApiOption);
	if (value !== null && typeof value === "object")
		return (
			(value.properties?.type?.const === "browser.side_effect" &&
				value.properties?.schemaVersion?.const === 2) ||
			value.$ref === "#/components/schemas/BrowserSideEffectEventV2" ||
			Object.values(value).some(hasSelectedBrowserSideEffectOpenApiOption)
		);
	return false;
}

function hasSelectedBrowserSideEffectEventOpenApiOption(value) {
	return (
		value.components?.schemas?.BrowserSideEffectEventV2 !== undefined ||
		[
			"PersistedConversationEventV2",
			"TaskProjectionV1",
			"TaskSseMessageV1",
		].some((name) =>
			hasSelectedBrowserSideEffectOpenApiOption(
				value.components?.schemas?.[name],
			),
		)
	);
}

function stripBrowserSideEffectJsonSchemaAdditions(value) {
	if (Array.isArray(value))
		return value
			.filter(
				(item) =>
					item?.$ref !== "#/$defs/BrowserSideEffectEventV2" &&
					item?.$ref !== "#/components/schemas/BrowserSideEffectEventV2" &&
					!(
						item?.properties?.type?.const === "browser.side_effect" &&
						item?.properties?.schemaVersion?.const === 2
					),
			)
			.map(stripBrowserSideEffectJsonSchemaAdditions);
	if (value !== null && typeof value === "object") {
		const result = {};
		for (const [key, item] of Object.entries(value))
			result[key] = stripBrowserSideEffectJsonSchemaAdditions(item);
		return result;
	}
	return value;
}

function isBrowserSideEffectEventV2JsonSchemaAddition(previous, current) {
	const schemaName = "BrowserSideEffectEventV2";
	const previousSchemas = previous.$defs ?? previous.components?.schemas ?? {};
	const currentSchemas = current.$defs ?? current.components?.schemas ?? {};
	if (
		previousSchemas[schemaName] !== undefined ||
		currentSchemas[schemaName] === undefined
	)
		return false;
	const normalized = stripBrowserSideEffectJsonSchemaAdditions(current);
	delete (normalized.$defs ?? normalized.components?.schemas)?.[schemaName];
	return sameValue(previous, normalized);
}

function hasSelectedBrowserSideEffectEventJsonSchemaAddition(value) {
	const schemas = value.$defs ?? value.components?.schemas ?? {};
	if (schemas.BrowserSideEffectEventV2 !== undefined) return true;
	const hasInline = (item) => {
		if (Array.isArray(item)) return item.some(hasInline);
		if (item !== null && typeof item === "object")
			return (
				(item.properties?.type?.const === "browser.side_effect" &&
					item.properties?.schemaVersion?.const === 2) ||
				Object.values(item).some(hasInline)
			);
		return false;
	};
	return Object.values(schemas).some(hasInline);
}

// #2908 为模型回退新增 schemaVersion 2 事件，额外记录会话原所选选项与受理时的显示名。
// 旧 V1 回退事件与 V1 读取方保持不变，只有 V2 混合版本事件历史（含 Task 投影）新增这一选项。
// 新增的 Schema 内容按摘要固定：基线尚无该事件时，只去掉与摘要一致的新增，其余差异仍须由
// 其他例外逐项放行；字段、约束或宿主的任何漂移都会留在差异里并失败。
const modelSelectionFallbackV2Name = "ModelSelectionFallbackEventV2";
const modelSelectionFallbackV2Ref = `#/components/schemas/${modelSelectionFallbackV2Name}`;
const modelSelectionFallbackV2Digest =
	"5f5177398821443a45362894767344a108d3f1a41df265c329b37d89c3886720";
const modelSelectionFallbackV2Hosts = [
	"PersistedConversationEventV2",
	"TaskProjectionV1",
	"TaskSseMessageV1",
];

function isModelSelectionFallbackV2OpenApiOption(value) {
	return (
		value !== null &&
		typeof value === "object" &&
		!Array.isArray(value) &&
		((value.properties?.type?.const === "model.selection.fell_back" &&
			value.properties?.schemaVersion?.const === 2) ||
			value.$ref === modelSelectionFallbackV2Ref)
	);
}

function modelSelectionFallbackV2Options(value, found = []) {
	if (Array.isArray(value)) {
		for (const item of value) {
			if (isModelSelectionFallbackV2OpenApiOption(item)) found.push(item);
			else modelSelectionFallbackV2Options(item, found);
		}
	} else if (value !== null && typeof value === "object") {
		for (const item of Object.values(value))
			modelSelectionFallbackV2Options(item, found);
	}
	return found;
}

function hasModelSelectionFallbackV2OpenApiAddition(value) {
	const schemas = value.components?.schemas ?? {};
	return (
		schemas[modelSelectionFallbackV2Name] !== undefined ||
		modelSelectionFallbackV2Options(schemas).length > 0
	);
}

function stripModelSelectionFallbackV2Options(value) {
	if (Array.isArray(value))
		return value
			.filter((item) => !isModelSelectionFallbackV2OpenApiOption(item))
			.map(stripModelSelectionFallbackV2Options);
	if (value !== null && typeof value === "object") {
		const result = {};
		for (const [key, item] of Object.entries(value))
			result[key] = stripModelSelectionFallbackV2Options(item);
		return result;
	}
	return value;
}

function isPinnedModelSelectionFallbackV2Schema(value) {
	return (
		createHash("sha256").update(JSON.stringify(value)).digest("hex") ===
		modelSelectionFallbackV2Digest
	);
}

/**
 * 基线没有 #2908 回退事件 V2 时，去掉当前文档中与摘要一致、且只出现在三个宿主里的新增。
 * 新增与摘要不符或出现在其他 Schema 时原样返回，让差异继续按破坏性变更判定。
 */
function normalizeModelSelectionFallbackV2OpenApiAddition(previous, current) {
	if (
		hasModelSelectionFallbackV2OpenApiAddition(previous) ||
		!hasModelSelectionFallbackV2OpenApiAddition(current)
	)
		return current;
	const schemas = current.components.schemas;
	const component = schemas[modelSelectionFallbackV2Name];
	if (
		component !== undefined &&
		!isPinnedModelSelectionFallbackV2Schema(component)
	)
		return current;
	const options = modelSelectionFallbackV2Hosts.flatMap((name) =>
		modelSelectionFallbackV2Options(schemas[name]),
	);
	if (
		!options.every((option) =>
			option.$ref === modelSelectionFallbackV2Ref
				? component !== undefined
				: isPinnedModelSelectionFallbackV2Schema(option),
		) ||
		modelSelectionFallbackV2Options(schemas).length !== options.length
	)
		return current;
	const normalized = structuredClone(current);
	for (const name of modelSelectionFallbackV2Hosts) {
		if (normalized.components.schemas[name] !== undefined)
			normalized.components.schemas[name] =
				stripModelSelectionFallbackV2Options(
					normalized.components.schemas[name],
				);
	}
	delete normalized.components.schemas[modelSelectionFallbackV2Name];
	return normalized;
}

// #2979 新增思考过程事件：Runtime V2 `reasoning` 与浏览器 V2 `reasoning.delta`，两者只做加法。
// Runtime 事件联合多一个选项；浏览器事件只进入 V2 会话 SSE、会话详情与执行详情，任务投影和
// V1 读取方不变。新增 Schema 的内容按摘要固定，宿主与出现位置也逐一固定：基线已有该 Schema、
// 内容与摘要不符、缺少任一宿主，或新增出现在其他位置时原样返回，让差异按破坏性变更判定。
const persistedConversationEventV2Ref =
	"#/components/schemas/PersistedConversationEventV2";
const conversationEventAdditions = [
	{
		name: "RuntimeReasoningEventV2",
		digest: "06b22aa7e929072dc276753280769c9f2956783d1c428c629b165b276d24f142",
		// 宿主联合直接多一个引用选项。
		unionHosts: ["RuntimeEvent"],
		itemHosts: [],
	},
	{
		name: "RuntimePhasedTextEventV2",
		digest: "b756411b8771ac02e0f624381522bda80595b82e596d341e97ecc857c32fa7f1",
		unionHosts: ["RuntimeEvent"],
		itemHosts: [],
	},
	{
		name: "ReasoningDeltaEventV2",
		digest: "d86593d02128f2c808ec65a88de522c234b8e8855084c82ddd48a723d8464ce0",
		unionHosts: ["ConversationSseMessageV2"],
		// 详情的 events.items 由原引用变为「原引用 + 思考过程」两项 anyOf。
		itemHosts: [
			"ConversationDetailProjectionV2",
			"ExecutionDetailProjectionV2",
		],
	},
];

function replaceReasoningEventItems(value, pair, replacement, found) {
	if (sameValue(value, pair)) {
		found.count += 1;
		return structuredClone(replacement);
	}
	if (Array.isArray(value))
		return value.map((item) =>
			replaceReasoningEventItems(item, pair, replacement, found),
		);
	if (value !== null && typeof value === "object")
		return Object.fromEntries(
			Object.entries(value).map(([key, item]) => [
				key,
				replaceReasoningEventItems(item, pair, replacement, found),
			]),
		);
	return value;
}

function normalizeConversationEventOpenApiAddition(previous, current) {
	let normalized = current;
	for (const addition of conversationEventAdditions) {
		const ref = `#/components/schemas/${addition.name}`;
		const component = normalized.components?.schemas?.[addition.name];
		if (
			previous.components?.schemas?.[addition.name] !== undefined ||
			component === undefined
		)
			continue;
		if (
			createHash("sha256").update(JSON.stringify(component)).digest("hex") !==
			addition.digest
		)
			return current;
		const candidate = structuredClone(normalized);
		const schemas = candidate.components.schemas;
		delete schemas[addition.name];
		for (const host of addition.unionHosts) {
			const options = schemas[host]?.anyOf;
			const index = Array.isArray(options)
				? options.findIndex((option) => sameValue(option, { $ref: ref }))
				: -1;
			if (index === -1) return current;
			options.splice(index, 1);
		}
		const pair = {
			anyOf: [{ $ref: persistedConversationEventV2Ref }, { $ref: ref }],
		};
		for (const host of addition.itemHosts) {
			const found = { count: 0 };
			if (schemas[host] === undefined) return current;
			schemas[host] = replaceReasoningEventItems(
				schemas[host],
				pair,
				{ $ref: persistedConversationEventV2Ref },
				found,
			);
			if (found.count === 0) return current;
		}
		// 新增出现在其他位置时，残留的引用本身就是与基线的差异，最终比较照常失败。
		normalized = candidate;
	}
	return normalized;
}

// #3336：已有 Task 状态事实只进入三个 V2 会话读取宿主；固定 Schema 摘要，不放宽事件内容。
function normalizeConversationTaskStatusOpenApiAddition(previous, current) {
	const name = "TaskStatusEventV1";
	const ref = `#/components/schemas/${name}`;
	const component = current.components?.schemas?.[name];
	if (
		previous.components?.schemas?.[name] !== undefined ||
		component === undefined
	)
		return current;
	if (
		createHash("sha256").update(JSON.stringify(component)).digest("hex") !==
		"95b3bd9ece3cc23b1878674d396299a744532f78f9e8a4195bd2b70c3ca6cc99"
	)
		return current;
	const candidate = structuredClone(current);
	const schemas = candidate.components.schemas;
	const options = schemas.ConversationSseMessageV2?.anyOf;
	if (
		!Array.isArray(options) ||
		options.filter((option) => sameValue(option, { $ref: ref })).length !== 1
	)
		return current;
	schemas.ConversationSseMessageV2.anyOf = options.filter(
		(option) => !sameValue(option, { $ref: ref }),
	);
	const previousItems = {
		anyOf: [
			{ $ref: persistedConversationEventV2Ref },
			{ $ref: "#/components/schemas/ReasoningDeltaEventV2" },
		],
	};
	const currentItems = { anyOf: [...previousItems.anyOf, { $ref: ref }] };
	for (const [host, expectedCount] of [
		["ConversationDetailProjectionV2", 1],
		["ExecutionDetailProjectionV2", 2],
	]) {
		const found = { count: 0 };
		if (schemas[host] === undefined) return current;
		schemas[host] = replaceReasoningEventItems(
			schemas[host],
			currentItems,
			previousItems,
			found,
		);
		if (found.count !== expectedCount) return current;
	}
	delete schemas[name];
	// 其他位置借用此事件仍然拒绝，不能借兼容例外扩大请求或其他读取接口。
	if (JSON.stringify(candidate).includes(JSON.stringify(ref))) return current;
	return candidate;
}

// #3376 执行中消息有界排队：`task.status` 增加只用于 Web/渠道排队消息的取消原因分支，浏览器
// V1 增加撤回排队消息的命令，V2 会话读取增加可选的排队状态。新增节点按摘要固定，且只能在
// 基线没有它们时剥离；其他位置引用新 Schema 或改变已有节点仍然拒绝。
function normalizeBoundedQueueOpenApiAddition(previous, current) {
	const digestOf = (value) =>
		createHash("sha256").update(JSON.stringify(value)).digest("hex");
	const candidate = structuredClone(current);
	const schemas = candidate.components?.schemas;
	const previousSchemas = previous.components?.schemas;
	if (!schemas || !previousSchemas) return current;
	const cancelReasonDigest =
		"a26c5bf7a81686b018f70de5972879331331a47a51967c9413eeac0bba3723fa";
	const options = schemas.TaskStatusEventV1?.properties?.payload?.anyOf;
	const previousOptions =
		previousSchemas.TaskStatusEventV1?.properties?.payload?.anyOf;
	// 基线可能还没有 TaskStatusEventV1（#3336 之前）；先剥离本次分支，再交给 #3336 的摘要核对。
	if (
		Array.isArray(options) &&
		digestOf(options.at(-1)) === cancelReasonDigest &&
		(previousOptions === undefined ||
			(Array.isArray(previousOptions) &&
				options.length === previousOptions.length + 1 &&
				!previousOptions.some(
					(option) => digestOf(option) === cancelReasonDigest,
				)))
	)
		schemas.TaskStatusEventV1.properties.payload.anyOf = options.slice(0, -1);
	const withdrawalPath = "/api/v1/conversations/{conversationId}/withdrawals";
	const additions = [
		[
			"WithdrawCommandRequestV1",
			"f2d59d9a35496f0709bd7b32b075b527c303ede7178d52aaa012705c7e5e85b2",
		],
		[
			"WithdrawalAcceptedProjectionV1",
			"18fcd65b59e8d7e117b28af3908afe1de62b78539bc38a01f1796bb8abf71601",
		],
		[
			"QueuedMessageStateV2",
			"66055b269a3955e6a347d763ed7f69cf344fe5d5fede11657db9789b222110dd",
		],
	];
	for (const [name, digest] of additions)
		if (
			previousSchemas[name] === undefined &&
			schemas[name] !== undefined &&
			digestOf(schemas[name]) === digest
		)
			delete schemas[name];
	if (
		previous.paths?.[withdrawalPath] === undefined &&
		candidate.paths?.[withdrawalPath] !== undefined &&
		digestOf(candidate.paths[withdrawalPath]) ===
			"08de1a81b5575604513c0b8df082d3ce035c5d0215a0325634f32bd2e20ee85e"
	)
		delete candidate.paths[withdrawalPath];
	const detail = schemas.ConversationDetailProjectionV2?.properties;
	if (
		detail?.queue !== undefined &&
		previousSchemas.ConversationDetailProjectionV2?.properties?.queue ===
			undefined &&
		digestOf(detail.queue) ===
			"ef60b5dfc6840b4a3c52c0ca167df17c8822c6cd4ef1b6fbb8967e2f81b2309a" &&
		!schemas.ConversationDetailProjectionV2.required?.includes("queue")
	)
		delete detail.queue;
	// 新 Schema 只能由上面固定的宿主引用。
	for (const name of [
		"WithdrawCommandRequestV1",
		"WithdrawalAcceptedProjectionV1",
		"QueuedMessageStateV2",
	])
		if (
			previousSchemas[name] === undefined &&
			JSON.stringify(candidate).includes(
				JSON.stringify(`#/components/schemas/${name}`),
			)
		)
			return current;
	return candidate;
}

// #3226 回答内 `sandbox:` 引用发布的结果文件：浏览器 V2 `result.file` 与 Runtime V2 `file`
// 事件在 V1 字段之外携带规范化的 `workspaceReference`，运行期文件交换的结果请求新增同名可选
// 字段，三者都只做加法。事件 Schema 与请求字段的内容按摘要固定，宿主逐一固定：基线已有该新增、
// 内容与摘要不符、缺少宿主，或新增出现在其他位置时原样返回，让差异按破坏性变更判定。
const sandboxResultFileEventAdditions = [
	{
		name: "ResultFileEventV2",
		type: "result.file",
		digest: "eae25b13ff52289ec244c706cacb8c493b00e97205bafe97e95f9e9545d843e0",
		hosts: [
			"PersistedConversationEventV2",
			"TaskProjectionV1",
			"TaskSseMessageV1",
		],
	},
	{
		name: "RuntimeFileEventV2",
		type: "file",
		digest: "1c602f5601c8cbea17dc7b127f7d754d1ee9b115bd469f0d31f0ee6480954e49",
		hosts: ["RuntimeEvent", "RuntimeEventReplayResponseV4"],
	},
];
const sandboxWorkspaceReferenceRequestDigest =
	"189af9901c0e9522547c3683cc4e47334c116f0f2def29f40007ad232a9f1136";

function sandboxDigest(value) {
	return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function isSandboxResultFileEventOption(value, addition) {
	return (
		value !== null &&
		typeof value === "object" &&
		!Array.isArray(value) &&
		(value.$ref === `#/components/schemas/${addition.name}` ||
			(value.properties?.type?.const === addition.type &&
				value.properties?.schemaVersion?.const === 2 &&
				value.properties?.payload?.properties?.workspaceReference !==
					undefined))
	);
}

function sandboxResultFileEventOptions(value, addition, found = []) {
	if (Array.isArray(value)) {
		for (const item of value) {
			if (isSandboxResultFileEventOption(item, addition)) found.push(item);
			else sandboxResultFileEventOptions(item, addition, found);
		}
	} else if (value !== null && typeof value === "object") {
		for (const item of Object.values(value))
			sandboxResultFileEventOptions(item, addition, found);
	}
	return found;
}

function stripSandboxResultFileEventOptions(value, addition) {
	if (Array.isArray(value))
		return value
			.filter((item) => !isSandboxResultFileEventOption(item, addition))
			.map((item) => stripSandboxResultFileEventOptions(item, addition));
	if (value !== null && typeof value === "object")
		return Object.fromEntries(
			Object.entries(value).map(([key, item]) => [
				key,
				stripSandboxResultFileEventOptions(item, addition),
			]),
		);
	return value;
}

function isSandboxResultExchangeRequest(value) {
	return (
		value !== null &&
		typeof value === "object" &&
		!Array.isArray(value) &&
		value.properties?.operation?.const === "result" &&
		value.properties?.schemaVersion?.const === 2 &&
		value.properties?.executionGrant !== undefined &&
		value.properties?.workspaceReference !== undefined
	);
}

function stripSandboxResultExchangeRequestField(value, found) {
	if (Array.isArray(value))
		return value.map((item) =>
			stripSandboxResultExchangeRequestField(item, found),
		);
	if (value === null || typeof value !== "object") return value;
	if (isSandboxResultExchangeRequest(value)) {
		found.push(value.properties.workspaceReference);
		if (value.required?.includes("workspaceReference")) found.required = true;
		const properties = { ...value.properties };
		delete properties.workspaceReference;
		return { ...value, properties };
	}
	return Object.fromEntries(
		Object.entries(value).map(([key, item]) => [
			key,
			stripSandboxResultExchangeRequestField(item, found),
		]),
	);
}

/**
 * 基线没有 #3226 新增时，去掉当前文档中与摘要一致、且只出现在既定宿主里的事件选项，以及
 * 运行期文件交换结果请求上与摘要一致的可选 `workspaceReference`。
 */
function normalizeSandboxResultFileOpenApiAddition(previous, current) {
	let normalized = current;
	for (const addition of sandboxResultFileEventAdditions) {
		const previousSchemas = previous.components?.schemas ?? {};
		if (
			previousSchemas[addition.name] !== undefined ||
			sandboxResultFileEventOptions(previousSchemas, addition).length > 0
		)
			continue;
		const schemas = normalized.components?.schemas ?? {};
		const allOptions = sandboxResultFileEventOptions(schemas, addition);
		const component = schemas[addition.name];
		if (component === undefined && allOptions.length === 0) continue;
		if (component !== undefined && sandboxDigest(component) !== addition.digest)
			return current;
		const hosted = addition.hosts.flatMap((name) =>
			sandboxResultFileEventOptions(schemas[name], addition),
		);
		if (
			hosted.length === 0 ||
			hosted.length !== allOptions.length ||
			!hosted.every((option) =>
				option.$ref === `#/components/schemas/${addition.name}`
					? component !== undefined
					: sandboxDigest(option) === addition.digest,
			)
		)
			return current;
		const candidate = structuredClone(normalized);
		for (const name of addition.hosts) {
			if (candidate.components.schemas[name] !== undefined)
				candidate.components.schemas[name] = stripSandboxResultFileEventOptions(
					candidate.components.schemas[name],
					addition,
				);
		}
		delete candidate.components.schemas[addition.name];
		normalized = candidate;
	}
	const previousFields = [];
	stripSandboxResultExchangeRequestField(previous, previousFields);
	if (previousFields.length > 0) return normalized;
	const fields = [];
	const stripped = stripSandboxResultExchangeRequestField(normalized, fields);
	if (fields.length === 0) return normalized;
	if (
		fields.required ||
		!fields.every(
			(field) =>
				sandboxDigest(field) === sandboxWorkspaceReferenceRequestDigest,
		)
	)
		return current;
	return stripped;
}

const preparingSessionAvailability = {
	enum: ["preparing", "ready", "unavailable"],
	type: "string",
};
const updatingSessionAvailability = {
	enum: ["preparing", "ready", "unavailable", "updating"],
	type: "string",
};

/** Exactly the #1534 Session availability or its #1523 "updating" extension. */
function isSessionAvailabilityProperty(value) {
	return (
		sameValue(value, preparingSessionAvailability) ||
		sameValue(value, updatingSessionAvailability)
	);
}

// #1534 adds the optional Session availability to the Web Conversation detail.
function isConversationSessionAvailabilityOpenApiAddition(previous, current) {
	const name = "ConversationDetailProjectionV2";
	const previousDetail = previous.components?.schemas?.[name];
	const currentDetail = current.components?.schemas?.[name];
	if (
		!previousDetail?.properties ||
		Object.hasOwn(previousDetail.properties, "sessionAvailability") ||
		!isSessionAvailabilityProperty(
			currentDetail?.properties?.sessionAvailability,
		) ||
		currentDetail.required?.includes("sessionAvailability")
	)
		return false;
	const normalized = structuredClone(current);
	delete normalized.components.schemas[name].properties.sessionAvailability;
	return sameValue(previous, normalized);
}

// #1523 adds only the "updating" value while a Session Sandbox upgrades.
function isConversationSessionUpdatingOpenApiAddition(previous, current) {
	const name = "ConversationDetailProjectionV2";
	const previousDetail = previous.components?.schemas?.[name];
	const currentDetail = current.components?.schemas?.[name];
	if (
		!sameValue(
			previousDetail?.properties?.sessionAvailability,
			preparingSessionAvailability,
		) ||
		!sameValue(
			currentDetail?.properties?.sessionAvailability,
			updatingSessionAvailability,
		) ||
		currentDetail.required?.includes("sessionAvailability")
	)
		return false;
	const normalized = structuredClone(current);
	normalized.components.schemas[name].properties.sessionAvailability =
		structuredClone(preparingSessionAvailability);
	return sameValue(previous, normalized);
}

// #1707 adds only the approved session-authenticated Skill metadata reads.
function isSkillHubReadOpenApiAddition(previous, current) {
	const paths = ["/api/v2/skills", "/api/v2/skills/versions/{skillVersionId}"];
	const schemas = ["SkillHubVersionMetadataV1", "SkillHubDirectoryPageV1"];
	if (
		paths.some((path) => previous.paths?.[path] !== undefined) ||
		schemas.some((name) => previous.components?.schemas?.[name] !== undefined)
	)
		return false;
	const addition = {
		paths: Object.fromEntries(
			paths.map((path) => [path, current.paths?.[path]]),
		),
		schemas: Object.fromEntries(
			schemas.map((name) => [name, current.components?.schemas?.[name]]),
		),
	};
	if (
		createHash("sha256").update(JSON.stringify(addition)).digest("hex") !==
		"055b0d8a2b70e16a0c8aab3dd44218bb7f0115f1712047226fec9f270fffa79f"
	)
		return false;
	const normalized = structuredClone(current);
	for (const path of paths) delete normalized.paths[path];
	for (const name of schemas) delete normalized.components.schemas[name];
	return sameValue(previous, normalized);
}

// #2000 publishes only the existing Skill installation route contract.
function isSkillHubInstallationOpenApiAddition(previous, current) {
	const paths = [
		"/api/v2/skills/installations",
		"/api/v2/skills/installations/{installationId}",
	];
	const schemas = [
		"SkillHubInstallationCommandV1",
		"SkillHubInstallationResponseV1",
		"SkillHubInstallationV1",
	];
	if (
		paths.some((path) => previous.paths?.[path] !== undefined) ||
		schemas.some((name) => previous.components?.schemas?.[name] !== undefined)
	)
		return false;
	const addition = {
		paths: Object.fromEntries(
			paths.map((path) => [path, current.paths?.[path]]),
		),
		schemas: Object.fromEntries(
			schemas.map((name) => [name, current.components?.schemas?.[name]]),
		),
	};
	if (
		createHash("sha256").update(JSON.stringify(addition)).digest("hex") !==
		"28386c2c315dc339d8148d9bd298f7d5de36a9bc18cbba1ca195ca469e99c824"
	)
		return false;
	const normalized = structuredClone(current);
	for (const path of paths) delete normalized.paths[path];
	for (const name of schemas) delete normalized.components.schemas[name];
	return sameValue(previous, normalized);
}

// #2189 publishes the Skill version publication/review/revoke API additively.
function isSkillHubPublicationOpenApiAddition(previous, current) {
	const paths = [
		"/api/v2/skills/versions",
		"/api/v2/skills/versions/{skillVersionId}/review",
		"/api/v2/skills/versions/{skillVersionId}/revoke",
	];
	const schemas = [
		"SkillHubPublicationRequestV1",
		"SkillHubPublicationVersionV1",
		"SkillHubPublicationResponseV1",
		"SkillHubReviewRequestV1",
	];
	if (
		paths.some((path) => previous.paths?.[path] !== undefined) ||
		schemas.some((name) => previous.components?.schemas?.[name] !== undefined)
	)
		return false;
	const addition = {
		paths: Object.fromEntries(
			paths.map((path) => [path, current.paths?.[path]]),
		),
		schemas: Object.fromEntries(
			schemas.map((name) => [name, current.components?.schemas?.[name]]),
		),
	};
	if (
		createHash("sha256").update(JSON.stringify(addition)).digest("hex") !==
		"3e30138413e708c3e3ec985fa263efacff806263d63ff1f9bbefcdfd11596fe5"
	)
		return false;
	const normalized = structuredClone(current);
	for (const path of paths) delete normalized.paths[path];
	for (const name of schemas) delete normalized.components.schemas[name];
	return sameValue(previous, normalized);
}

// #2905 publishes the system administrator pending-review queue read additively;
// the existing review command and every published schema stay unchanged.
function isSkillHubReviewQueueOpenApiAddition(previous, current) {
	const paths = ["/api/v2/skills/reviews"];
	const schemas = ["SkillHubReviewQueueItemV1", "SkillHubReviewQueuePageV1"];
	if (
		paths.some((path) => previous.paths?.[path] !== undefined) ||
		schemas.some((name) => previous.components?.schemas?.[name] !== undefined)
	)
		return false;
	const addition = {
		paths: Object.fromEntries(
			paths.map((path) => [path, current.paths?.[path]]),
		),
		schemas: Object.fromEntries(
			schemas.map((name) => [name, current.components?.schemas?.[name]]),
		),
	};
	if (
		createHash("sha256").update(JSON.stringify(addition)).digest("hex") !==
		"08f359f7a20b96cba61175dccfcfd073adb6a604c7b23698196f3abf4b573d50"
	)
		return false;
	const normalized = structuredClone(current);
	for (const path of paths) delete normalized.paths[path];
	for (const name of schemas) delete normalized.components.schemas[name];
	return sameValue(previous, normalized);
}

// #3046 新增系统管理员读取他人待审版本正文的只读入口；版本详情、目录、审核队列与全部既有 schema
// 保持不变，新增路径与投影用写死的 SHA-256 固定，任何改动都会使门禁失败。
function isSkillHubReviewContentOpenApiAddition(previous, current) {
	const paths = ["/api/v2/skills/reviews/{skillVersionId}/content"];
	const schemas = ["SkillHubReviewContentV1"];
	if (
		paths.some((path) => previous.paths?.[path] !== undefined) ||
		schemas.some((name) => previous.components?.schemas?.[name] !== undefined)
	)
		return false;
	const addition = {
		paths: Object.fromEntries(
			paths.map((path) => [path, current.paths?.[path]]),
		),
		schemas: Object.fromEntries(
			schemas.map((name) => [name, current.components?.schemas?.[name]]),
		),
	};
	if (
		createHash("sha256").update(JSON.stringify(addition)).digest("hex") !==
		"1fbe96d347d71e2e0579b931c94e431ba99b9c43291bd034b978329cbb306848"
	)
		return false;
	const normalized = structuredClone(current);
	for (const path of paths) delete normalized.paths[path];
	for (const name of schemas) delete normalized.components.schemas[name];
	return sameValue(previous, normalized);
}

// #3034 新增创建失败类别的只读入口；Agent、申请、命令响应和全部既有 schema 保持不变。
function isAgentCreationFailureOpenApiAddition(previous, current) {
	const path = "/api/v2/agents/{agentId}/creation-failure";
	const schemas = [
		"AgentCreationFailureCategoryV1",
		"AgentCreationFailureProjectionV1",
	];
	if (
		previous.paths?.[path] !== undefined ||
		schemas.some((name) => previous.components?.schemas?.[name] !== undefined)
	)
		return false;
	const addition = {
		paths: { [path]: current.paths?.[path] },
		schemas: Object.fromEntries(
			schemas.map((name) => [name, current.components?.schemas?.[name]]),
		),
	};
	if (
		createHash("sha256").update(JSON.stringify(addition)).digest("hex") !==
		"f3ed8b326b54d40557e2f8a29b168f02532ded0436686fb950f3c17a10915449"
	)
		return false;
	const normalized = structuredClone(current);
	delete normalized.paths[path];
	for (const name of schemas) delete normalized.components.schemas[name];
	return sameValue(previous, normalized);
}

// #2910 新增带 Owner 有效状态的 Agent 详情只读入口；AgentProjectionV2、列表、命令响应和全部既有 schema 保持不变。
function isAgentDetailOwnerStatusOpenApiAddition(previous, current) {
	const path = "/api/v2/agents/{agentId}/detail";
	const schemas = [
		"AgentOwnerProjectionV1",
		"AgentDetailConfigurationProjectionV1",
		"AgentDetailProjectionV1",
	];
	if (
		previous.paths?.[path] !== undefined ||
		schemas.some((name) => previous.components?.schemas?.[name] !== undefined)
	)
		return false;
	const addition = {
		paths: { [path]: current.paths?.[path] },
		schemas: Object.fromEntries(
			schemas.map((name) => [name, current.components?.schemas?.[name]]),
		),
	};
	if (
		createHash("sha256").update(JSON.stringify(addition)).digest("hex") !==
		"f7ded998e7ae0effe4ac2a123310ecdc2e703171962836b9e4bcfd2202fb7a4a"
	)
		return false;
	const normalized = structuredClone(current);
	delete normalized.paths[path];
	for (const name of schemas) delete normalized.components.schemas[name];
	return sameValue(previous, normalized);
}

// #3033 新增系统管理员读取单个 Agent 的只读入口，响应复用既有 AgentProjectionV2；
// 全部既有路径与 schema 保持不变，新增路径用写死的 SHA-256 固定。
function isAdministratorAgentDetailOpenApiAddition(previous, current) {
	const path = "/api/v2/admin/agents/{agentId}";
	if (
		previous.paths?.[path] !== undefined ||
		createHash("sha256")
			.update(JSON.stringify(current.paths?.[path] ?? null))
			.digest("hex") !==
			"8e8de1748080a0247e4829badd679e5fe631eadb57d0b2251d9ef68dad535e90"
	)
		return false;
	const normalized = structuredClone(current);
	delete normalized.paths[path];
	return sameValue(previous, normalized);
}

// #3070 只给 Owner 读取的 Agent 投影增加可选的管理修订号（浏览器授予/撤销用户 API 授权的
// expectedRevision）。字段必须可选、为 [0, MAX_SAFE_INTEGER] 的整数；其他字段与路径保持不变。
const agentManagementRevisionProjection = {
	maximum: Number.MAX_SAFE_INTEGER,
	minimum: 0,
	type: "integer",
};
function isAgentManagementRevisionOpenApiAddition(previous, current) {
	const names = ["AgentProjectionV2", "AgentDetailProjectionV1"];
	const normalized = structuredClone(current);
	let changed = false;
	for (const name of names) {
		const before = previous.components?.schemas?.[name];
		const schema = normalized.components?.schemas?.[name];
		if (!before || !schema?.properties?.managementRevision) continue;
		if (
			before.properties?.managementRevision !== undefined ||
			schema.required?.includes("managementRevision") ||
			!sameValue(
				schema.properties.managementRevision,
				agentManagementRevisionProjection,
			)
		)
			return false;
		delete schema.properties.managementRevision;
		changed = true;
	}
	return changed && sameValue(previous, normalized);
}

// #851 Agent 投影增加可选的 Connection 关联状态（PRD §9.1、工程 Spec §13.5.7）。字段必须可选，
// 取值只限四个展示状态；去掉该字段后两个 schema 与基线逐字节一致，其他路径与 schema 不变。
const agentConnectionAssociationProjection = {
	additionalProperties: false,
	properties: {
		status: {
			enum: ["processing", "associated", "failed", "unverified"],
			type: "string",
		},
	},
	required: ["status"],
	type: "object",
};
// #851 Agent 停用后的 Consumer 停用状态（工程 Spec §13.5.7）：只在四值枚举末尾追加
// disabling/disabled。基线已有四值字段时把当前字段还原为四值；基线没有该字段时整体去掉。
const agentConnectionAssociationDisableProjection = {
	...agentConnectionAssociationProjection,
	properties: {
		status: {
			enum: [
				...agentConnectionAssociationProjection.properties.status.enum,
				"disabling",
				"disabled",
			],
			type: "string",
		},
	},
};
// #4157 Owner 手工关联 Connection（PRD §9.1、工程 Spec §13.5.7）：只新增一个 Owner 路径，
// 内容按摘要固定；去掉该路径后其余契约必须与基线一致。
const agentConnectionAssociationOwnerPath =
	"/api/v2/agents/{agentId}/connection-association";
const agentConnectionAssociationOwnerDigest =
	"fc43c9667b3057794f9b0a4fb3f08320c05e0b7011f5760c6932a45249222f04";
function normalizeAgentConnectionAssociationOwnerOpenApiAddition(
	previous,
	current,
) {
	const path = current.paths?.[agentConnectionAssociationOwnerPath];
	if (
		!path ||
		previous.paths?.[agentConnectionAssociationOwnerPath] !== undefined ||
		createHash("sha256").update(JSON.stringify(path)).digest("hex") !==
			agentConnectionAssociationOwnerDigest
	)
		return current;
	const normalized = structuredClone(current);
	delete normalized.paths[agentConnectionAssociationOwnerPath];
	return normalized;
}
function normalizeAgentConnectionAssociationOpenApiAddition(previous, current) {
	const names = ["AgentProjectionV2", "AgentDetailProjectionV1"];
	let normalized;
	for (const name of names) {
		const before = previous.components?.schemas?.[name];
		const schema = current.components?.schemas?.[name];
		const field = schema?.properties?.connectionAssociation;
		if (
			!before?.properties ||
			!field ||
			schema.required?.includes("connectionAssociation") ||
			!(
				sameValue(field, agentConnectionAssociationProjection) ||
				sameValue(field, agentConnectionAssociationDisableProjection)
			)
		)
			continue;
		const previousField = before.properties.connectionAssociation;
		if (previousField === undefined) {
			normalized ??= structuredClone(current);
			delete normalized.components.schemas[name].properties
				.connectionAssociation;
		} else if (
			sameValue(previousField, agentConnectionAssociationProjection) &&
			sameValue(field, agentConnectionAssociationDisableProjection)
		) {
			normalized ??= structuredClone(current);
			normalized.components.schemas[name].properties.connectionAssociation =
				structuredClone(agentConnectionAssociationProjection);
		}
	}
	return normalized ?? current;
}

// #3377：V2 会话读取中失败的回答新增可选的用户可见失败分类 `failure`（工程 Spec §16.1.1），
// 同时发布分类枚举与 strict 投影。去掉该可选字段与两个新组件后须与基线逐字节一致。
const executionFailureProjectionAddition = {
	ExecutionFailureCategoryV1: {
		enum: [
			"model_unavailable",
			"agent_updating",
			"session_preparation_failed",
			"attachment_unreadable",
			"authorization_revoked",
			"relay_key_unavailable",
			"queue_timeout",
			"conversation_unavailable",
			"internal_error",
		],
		type: "string",
	},
	ExecutionFailureProjectionV1: {
		additionalProperties: false,
		properties: {
			category: { $ref: "#/components/schemas/ExecutionFailureCategoryV1" },
			message: { maxLength: 512, minLength: 1, type: "string" },
		},
		required: ["category", "message"],
		type: "object",
	},
};
/**
 * 只做加法：基线的失败回答还没有 `failure` 时，去掉当前的该可选字段；基线没有两个新组件时一并
 * 去掉。字段或组件内容不符、被设为必填，或组件出现在其他位置时原样返回，让差异按破坏性变更判定。
 * 作为规范化步骤先于其他历史例外执行，早于 #3377 的基线仍按原摘要比较。
 */
function normalizeExecutionFailureProjectionOpenApiAddition(previous, current) {
	const failedBranch = (document) => {
		const options =
			document?.components?.schemas?.ConversationDetailProjectionV2?.properties
				?.messages?.items?.oneOf;
		const failed = Array.isArray(options)
			? options.filter(
					(option) => option?.properties?.status?.const === "failed",
				)
			: [];
		return failed.length === 1 ? failed[0] : undefined;
	};
	const branch = failedBranch(current);
	if (branch?.properties?.failure === undefined) return current;
	if (failedBranch(previous)?.properties?.failure !== undefined) return current;
	const names = Object.keys(executionFailureProjectionAddition);
	if (
		!sameValue(branch.properties.failure, {
			$ref: "#/components/schemas/ExecutionFailureProjectionV1",
		}) ||
		branch.required?.includes("failure") ||
		names.some(
			(name) =>
				!sameValue(
					current.components?.schemas?.[name],
					executionFailureProjectionAddition[name],
				) ||
				(previous.components?.schemas?.[name] !== undefined &&
					!sameValue(
						previous.components.schemas[name],
						executionFailureProjectionAddition[name],
					)),
		)
	)
		return current;
	const candidate = structuredClone(current);
	delete failedBranch(candidate).properties.failure;
	for (const name of names)
		if (previous.components?.schemas?.[name] === undefined)
			delete candidate.components.schemas[name];
	// 其他位置借用这两个组件仍然拒绝。
	const removed = names.filter(
		(name) => candidate.components.schemas[name] === undefined,
	);
	if (removed.length) {
		const text = JSON.stringify(candidate);
		if (
			removed.some((name) =>
				text.includes(JSON.stringify(`#/components/schemas/${name}`)),
			)
		)
			return current;
	}
	return candidate;
}

// #3035 把既有的浏览器目录搜索 GET /api/v2/directory/search 纳入 V2 契约；
// 新增路径与两个 strict 投影用写死的 SHA-256 固定，删除新增后须与基线逐字节一致。
// #3146 pins the pre-application candidate request and response; existing paths remain identical.
// #4444 adds an optional Idempotency-Key to candidate preview. Missing keys still fail
// closed at the route, while the wire remains compatible for old generated clients.
function isAgentDefaultPayerPreviewKeyOpenApiAddition(previous, current) {
	const path = "/api/v2/agent-applications/model-candidates";
	const before = previous.paths?.[path]?.post;
	const after = current.paths?.[path]?.post;
	if (!after || (before && before.parameters !== undefined)) return false;
	const expected = {
		in: "header",
		name: "Idempotency-Key",
		schema: {
			maxLength: 128,
			minLength: 1,
			pattern: "^[A-Za-z0-9._~-]+$",
			type: "string",
		},
	};
	if (
		!Array.isArray(after.parameters) ||
		after.parameters.length !== 1 ||
		!sameValue(after.parameters[0], expected)
	)
		return false;
	const normalized = structuredClone(after);
	delete normalized.parameters;
	if (!before) return true;
	normalized.description = before.description;
	return sameValue(before, normalized);
}

function isApplicationModelCandidates3146OpenApiAddition(previous, current) {
	const path = "/api/v2/agent-applications/model-candidates";
	const schemas = [
		"AgentApplicationModelCandidatesRequestV2",
		"AgentApplicationModelCandidatesResponseV2",
	];
	if (
		previous.paths?.[path] !== undefined ||
		schemas.some((name) => previous.components?.schemas?.[name] !== undefined)
	)
		return false;
	const addition = {
		paths: { [path]: current.paths?.[path] },
		schemas: Object.fromEntries(
			schemas.map((name) => [name, current.components?.schemas?.[name]]),
		),
	};
	if (
		createHash("sha256").update(JSON.stringify(addition)).digest("hex") !==
		"e80f8c41387c2cf13fe364e57fc03856de0a37eed7845c59f921bacba3b3bbc7"
	)
		return false;
	const normalized = structuredClone(current);
	delete normalized.paths[path];
	for (const name of schemas) delete normalized.components.schemas[name];
	return true;
}

function isDirectorySearchV2OpenApiAddition(previous, current) {
	const path = "/api/v2/directory/search";
	const schemas = ["DirectorySearchItemV1", "DirectorySearchResponseV1"];
	if (
		previous.paths?.[path] !== undefined ||
		schemas.some((name) => previous.components?.schemas?.[name] !== undefined)
	)
		return false;
	const addition = {
		paths: { [path]: current.paths?.[path] },
		schemas: Object.fromEntries(
			schemas.map((name) => [name, current.components?.schemas?.[name]]),
		),
	};
	if (
		createHash("sha256").update(JSON.stringify(addition)).digest("hex") !==
		"3672acc1fb55d76217ac8fdf6fda74fe49e45ce32d0ea55c86dab1112a44a3b4"
	)
		return false;
	const normalized = structuredClone(current);
	delete normalized.paths[path];
	for (const name of schemas) delete normalized.components.schemas[name];
	return sameValue(previous, normalized);
}

// #4445: accept only the administrator access operation; all existing contracts must match.
function isDashboardAccessV1Addition(previous, current) {
	const path = "/api/v1/ops/dashboard-access";
	if (previous.paths?.[path] || !current.paths?.[path]) return false;
	const digest = createHash("sha256")
		.update(JSON.stringify(current.paths[path]))
		.digest("hex");
	// Baselines predating the gate may acquire either published revision.
	if (
		digest !==
			"2ce0b46ddf08ea5328fe8aa4de8a3c0efc07802a173c80ecac39915abe115492" &&
		digest !==
			"ac7e86c2e10f7a03b6312d52343dc09c512ff6bfc1ce362d132bad8b4af3f413"
	)
		return false;
	const normalized = structuredClone(current);
	delete normalized.paths[path];
	return sameValue(previous, normalized);
}

// #4445: the administrator gate may return the configured dashboard URL on success.
function isDashboardUrlHeaderV1Addition(previous, current) {
	const path = "/api/v1/ops/dashboard-access";
	const headers = current.paths?.[path]?.get?.responses?.["204"]?.headers;
	if (
		!sameValue(headers, {
			"X-Operations-Dashboard-Url": {
				description: "Configured HTTPS dashboard URL, when available",
				schema: { format: "uri", type: "string" },
			},
		})
	)
		return false;
	const normalized = structuredClone(current);
	delete normalized.paths[path].get.responses["204"].headers;
	return sameValue(previous, normalized);
}

// #3058 把既有的运维观测查询 GET /api/v1/ops/observability 纳入浏览器 V1 契约；
// 新增路径与 strict 投影用写死的 SHA-256 固定，删除新增后须与基线逐字节一致。
function isObservabilityStatusV1OpenApiAddition(previous, current) {
	const path = "/api/v1/ops/observability";
	const schemas = ["ObservabilityStatusProjectionV1"];
	if (
		previous.paths?.[path] !== undefined ||
		schemas.some((name) => previous.components?.schemas?.[name] !== undefined)
	)
		return false;
	const addition = {
		paths: { [path]: current.paths?.[path] },
		schemas: Object.fromEntries(
			schemas.map((name) => [name, current.components?.schemas?.[name]]),
		),
	};
	if (
		createHash("sha256").update(JSON.stringify(addition)).digest("hex") !==
		"2df4d5c0d36b0fb2a9b7cdc8b70b1291167dedc30bf4328b723916cf95ced700"
	)
		return false;
	const normalized = structuredClone(current);
	delete normalized.paths[path];
	for (const name of schemas) delete normalized.components.schemas[name];
	return sameValue(previous, normalized);
}

// #2911 新增带扫码可用性的企微机器人状态 V2 入口；V1 状态响应、配置会话响应和全部既有 schema 保持不变。
// 新增路径与投影用写死的 SHA-256 固定，任何改动都会使门禁失败。
function isWecomBotQrAvailabilityOpenApiAddition(previous, current) {
	const path = "/api/v2/agents/{agentId}/wecom-bot";
	const schema = "WecomBotConnectionProjectionV2";
	if (
		previous.paths?.[path] !== undefined ||
		previous.components?.schemas?.[schema] !== undefined
	)
		return false;
	const addition = {
		paths: { [path]: current.paths?.[path] },
		schemas: { [schema]: current.components?.schemas?.[schema] },
	};
	if (
		createHash("sha256").update(JSON.stringify(addition)).digest("hex") !==
		"10d62369c397a995fa6366ae764eef2a7114d0a5c5ed37fd97670c7be84b11d4"
	)
		return false;
	const normalized = structuredClone(current);
	delete normalized.paths[path];
	delete normalized.components.schemas[schema];
	return sameValue(previous, normalized);
}

// #2904 新增版本详情与本人版本目录两条只读入口；已发布目录、原版本读取和全部既有 schema 保持不变。
function isSkillHubVersionDetailOpenApiAddition(previous, current) {
	const paths = [
		"/api/v2/skills/owned-versions",
		"/api/v2/skills/versions/{skillVersionId}/detail",
	];
	const schemas = [
		"SkillHubOwnedVersionV1",
		"SkillHubOwnedVersionPageV1",
		"SkillHubVersionDetailV1",
	];
	if (
		paths.some((path) => previous.paths?.[path] !== undefined) ||
		schemas.some((name) => previous.components?.schemas?.[name] !== undefined)
	)
		return false;
	const addition = {
		paths: Object.fromEntries(
			paths.map((path) => [path, current.paths?.[path]]),
		),
		schemas: Object.fromEntries(
			schemas.map((name) => [name, current.components?.schemas?.[name]]),
		),
	};
	if (
		createHash("sha256").update(JSON.stringify(addition)).digest("hex") !==
		"fb9cca77c144f04f33f98772d48777c6a58de3f69923279d63ed2d2e1ac5d9dd"
	)
		return false;
	const normalized = structuredClone(current);
	for (const path of paths) delete normalized.paths[path];
	for (const name of schemas) delete normalized.components.schemas[name];
	return sameValue(previous, normalized);
}

// #2953 在已有的 /api/v2/skills/installations 上新增本人安装列表 GET 与两个只读投影；
// 原 POST、DELETE 与全部既有 schema 保持不变。
function isSkillHubInstallationListOpenApiAddition(previous, current) {
	const path = "/api/v2/skills/installations";
	const schemas = [
		"SkillHubInstallationListItemV1",
		"SkillHubInstallationPageV1",
	];
	if (
		previous.paths?.[path]?.post === undefined ||
		previous.paths[path].get !== undefined ||
		current.paths?.[path]?.get === undefined ||
		schemas.some((name) => previous.components?.schemas?.[name] !== undefined)
	)
		return false;
	const addition = {
		get: current.paths[path].get,
		schemas: Object.fromEntries(
			schemas.map((name) => [name, current.components?.schemas?.[name]]),
		),
	};
	if (
		createHash("sha256").update(JSON.stringify(addition)).digest("hex") !==
		"c14d3f59dd8245a806bab06c827e53b335fa63393bf091f1917bfed90edd14df"
	)
		return false;
	const normalized = structuredClone(current);
	delete normalized.paths[path].get;
	for (const name of schemas) delete normalized.components.schemas[name];
	return sameValue(previous, normalized);
}

// #2906 新增 Skill 项目内容的读取与整体保存，以及由服务端打包、扫描、签名的网页发布；
// 发布响应复用既有 SkillHubPublicationResponseV1，已发布的项目、版本登记与导入接口保持不变。
function isSkillHubProjectContentOpenApiAddition(previous, current) {
	const paths = [
		"/api/v2/skills/projects/{projectId}/content",
		"/api/v2/skills/projects/{projectId}/versions",
	];
	const schemas = [
		"SkillHubProjectContentV1",
		"SkillHubProjectContentUpdateV1",
		"SkillHubProjectContentSaveResponseV1",
		"SkillHubProjectPublicationRequestV1",
	];
	if (
		previous.components?.schemas?.SkillHubPublicationResponseV1 === undefined ||
		paths.some((path) => previous.paths?.[path] !== undefined) ||
		schemas.some((name) => previous.components?.schemas?.[name] !== undefined)
	)
		return false;
	const addition = {
		paths: Object.fromEntries(
			paths.map((path) => [path, current.paths?.[path]]),
		),
		schemas: Object.fromEntries(
			schemas.map((name) => [name, current.components?.schemas?.[name]]),
		),
	};
	if (
		createHash("sha256").update(JSON.stringify(addition)).digest("hex") !==
		"06df660d487eb336ef631e6ba9bb216b0d7a1e02c87e7b78c771d373f8ef40b3"
	)
		return false;
	const normalized = structuredClone(current);
	for (const path of paths) delete normalized.paths[path];
	for (const name of schemas) delete normalized.components.schemas[name];
	return sameValue(previous, normalized);
}

// #2270 publishes the existing authenticated native metadata read route and
// projection as an additive Browser v2 consumer contract.
function isNativeMetadataOpenApiAddition(previous, current) {
	const paths = [
		"/api/v2/conversations/{conversationId}/executions/{executionId}/native-metadata",
	];
	const schemas = ["NativeMetadataProjectionV1"];
	if (
		paths.some((path) => previous.paths?.[path] !== undefined) ||
		schemas.some((name) => previous.components?.schemas?.[name] !== undefined)
	)
		return false;
	const addition = {
		paths: Object.fromEntries(
			paths.map((path) => [path, current.paths?.[path]]),
		),
		schemas: Object.fromEntries(
			schemas.map((name) => [name, current.components?.schemas?.[name]]),
		),
	};
	if (
		createHash("sha256").update(JSON.stringify(addition)).digest("hex") !==
		"154f4a712813f51a57ced4781f98a1f12a04777c632288a14c908135866070db"
	)
		return false;
	const normalized = structuredClone(current);
	for (const path of paths) delete normalized.paths[path];
	for (const name of schemas) delete normalized.components.schemas[name];
	return sameValue(previous, normalized);
}

// #4358 publishes the original subject's read of one Runtime isolation
// observation and its fixed projection as an additive Browser v2 contract. The
// reviewed path and schema are pinned and stripped so the addition composes with
// earlier reviewed additions; any other difference still fails the comparison.
const runtimeEvidenceReadPathV1 =
	"/api/v2/conversations/{conversationId}/executions/{executionId}/runtime-evidence/{evidenceRef}";
const runtimeEvidenceReadSchemaV1 =
	"RuntimeIsolationEvidencePrincipalProjectionV1";
function normalizeRuntimeEvidenceReadOpenApiAddition(previous, current) {
	if (
		previous.paths?.[runtimeEvidenceReadPathV1] !== undefined ||
		previous.components?.schemas?.[runtimeEvidenceReadSchemaV1] !== undefined
	)
		return current;
	const addition = {
		path: current.paths?.[runtimeEvidenceReadPathV1],
		schema: current.components?.schemas?.[runtimeEvidenceReadSchemaV1],
	};
	if (addition.path === undefined && addition.schema === undefined)
		return current;
	if (
		createHash("sha256").update(JSON.stringify(addition)).digest("hex") !==
		"7f5784e0c2fb02858cf3048d3719ea5aba7b9c781db0cda3d6410b24116ddc69"
	)
		return current;
	const normalized = structuredClone(current);
	delete normalized.paths[runtimeEvidenceReadPathV1];
	delete normalized.components.schemas[runtimeEvidenceReadSchemaV1];
	return normalized;
}

// #2562 publishes the existing native capability admission route and its
// bounded request/receipt schemas as an additive Browser v2 contract.
function isNativeCapabilityInvocationOpenApiAddition(previous, current) {
	const path =
		"/api/v2/conversations/{conversationId}/native-capability/invoke";
	const schemas = [
		"NativeCapabilityInvocationRequestV1",
		"NativeCapabilityInvocationResponseV1",
		"NativeCapabilityInvocationResultV1",
	];
	if (
		previous.paths?.[path] !== undefined ||
		schemas.some((name) => previous.components?.schemas?.[name] !== undefined)
	)
		return false;
	const normalized = structuredClone(current);
	delete normalized.paths[path];
	for (const name of schemas) delete normalized.components.schemas[name];
	return sameValue(previous, normalized);
}

function isNativeMetadataAndCapabilityOpenApiAddition(previous, current) {
	const metadataPath =
		"/api/v2/conversations/{conversationId}/executions/{executionId}/native-metadata";
	const capabilityPath =
		"/api/v2/conversations/{conversationId}/native-capability/invoke";
	const metadataSchemas = ["NativeMetadataProjectionV1"];
	const capabilitySchemas = [
		"NativeCapabilityInvocationRequestV1",
		"NativeCapabilityInvocationResponseV1",
		"NativeCapabilityInvocationResultV1",
	];
	const syntheticCombinedBaseline =
		previous.paths?.[metadataPath] === undefined &&
		previous.paths?.[capabilityPath] === undefined &&
		previous.components?.schemas?.NativeMetadataProjectionV1 === undefined &&
		previous.components?.schemas?.NativeMetadataProjectionV1OrV2 !== undefined;
	if (syntheticCombinedBaseline) {
		const addition = {
			paths: {
				[metadataPath]: current.paths?.[metadataPath],
				[capabilityPath]: current.paths?.[capabilityPath],
			},
			schemas: Object.fromEntries(
				[...metadataSchemas, ...capabilitySchemas].map((name) => [
					name,
					current.components?.schemas?.[name],
				]),
			),
		};
		if (
			createHash("sha256").update(JSON.stringify(addition)).digest("hex") !==
			"4ce869534756955ddc4dedb4fdace803ab74e5066b970ce3b52bef7290550380"
		)
			return false;
		const normalized = structuredClone(current);
		delete normalized.paths[metadataPath];
		delete normalized.paths[capabilityPath];
		for (const name of [...metadataSchemas, ...capabilitySchemas])
			delete normalized.components.schemas[name];
		return sameValue(previous, normalized);
	}
	if (
		previous.paths?.[metadataPath] !== undefined ||
		previous.paths?.[capabilityPath] !== undefined ||
		metadataSchemas.some((name) => previous.components?.schemas?.[name]) ||
		capabilitySchemas.some((name) => previous.components?.schemas?.[name])
	)
		return false;
	const currentWithoutMetadataV2 = structuredClone(current);
	if (
		currentWithoutMetadataV2.components?.schemas?.NativeMetadataProjectionV1OrV2
	) {
		currentWithoutMetadataV2.paths[metadataPath].get.parameters =
			currentWithoutMetadataV2.paths[metadataPath].get.parameters.filter(
				(parameter) => parameter.name !== "projectionVersion",
			);
		currentWithoutMetadataV2.paths[metadataPath].get.responses["200"] = {
			...currentWithoutMetadataV2.paths[metadataPath].get.responses["200"],
			content: {
				"application/json": {
					schema: {
						$ref: "#/components/schemas/NativeMetadataProjectionV1",
					},
				},
			},
		};
		delete currentWithoutMetadataV2.components.schemas
			.NativeMetadataProjectionV1OrV2;
	}
	const withoutCapability = structuredClone(currentWithoutMetadataV2);
	delete withoutCapability.paths[capabilityPath];
	for (const name of capabilitySchemas)
		delete withoutCapability.components.schemas[name];
	const withoutMetadata = structuredClone(currentWithoutMetadataV2);
	delete withoutMetadata.paths[metadataPath];
	for (const name of metadataSchemas)
		delete withoutMetadata.components.schemas[name];
	return (
		isNativeMetadataOpenApiAddition(previous, withoutCapability) &&
		isNativeCapabilityInvocationOpenApiAddition(previous, withoutMetadata)
	);
}

// #5329 adds a terminal reason using the existing public protocol error schema.
function normalizeNativeMetadataRefusalOpenApiAddition(previous, current) {
	const path =
		"/api/v2/conversations/{conversationId}/executions/{executionId}/native-metadata";
	const status = "409";
	const response = current.paths?.[path]?.get?.responses?.[status];
	if (
		previous.paths?.[path]?.get?.responses?.[status] !== undefined ||
		!sameValue(response, {
			content: {
				"application/json": {
					schema: { $ref: "#/components/schemas/PilotProtocolErrorV1" },
				},
			},
			description: "Original Session or projection is unavailable",
		})
	)
		return current;
	const normalized = structuredClone(current);
	delete normalized.paths[path].get.responses[status];
	return normalized;
}

// #4517: only clients opting in to the bounded display rows receive them.
function stripNegotiatedCommandDiscovery(document, previous) {
	const path =
		"/api/v2/conversations/{conversationId}/executions/{executionId}/native-metadata";
	const operation = document.paths?.[path]?.get;
	const parameter = operation?.parameters?.find(
		(entry) => entry.name === "includeDiscoveredCommands",
	);
	const schema = document.components?.schemas?.NativeMetadataProjectionV1OrV2;
	const field = schema?.anyOf?.at(-1)?.properties?.discoveredCommands;
	if (
		!parameter ||
		!field ||
		createHash("sha256")
			.update(JSON.stringify([parameter, field]))
			.digest("hex") !==
			"e17eaab357f150ef195252aeb297a690a79e0076fccf4505c55440917c5ef059"
	)
		return document;
	const copy = structuredClone(document);
	copy.paths[path].get.parameters = operation.parameters.filter(
		(entry) => entry !== parameter,
	);
	// A historical comparison may already contain the component before adding
	// its route. Preserve that component so unrelated schema edits still fail.
	const priorField =
		previous?.components?.schemas?.NativeMetadataProjectionV1OrV2?.anyOf?.at(-1)
			?.properties?.discoveredCommands;
	if (priorField === undefined)
		delete copy.components.schemas.NativeMetadataProjectionV1OrV2.anyOf.at(-1)
			.properties.discoveredCommands;
	return copy;
}

// The native metadata route already exists. This reviewed addition adds an
// explicit V2 command projection and an optional query negotiation while
// retaining the exact V1 response when the query is omitted.
function isNativeMetadataProjectionV2OpenApiAddition(previous, current) {
	const path =
		"/api/v2/conversations/{conversationId}/executions/{executionId}/native-metadata";
	const capabilityPath =
		"/api/v2/conversations/{conversationId}/native-capability/invoke";
	const schema = "NativeMetadataProjectionV1OrV2";
	const previousPath = previous.paths?.[path]?.get;
	const currentPath = current.paths?.[path]?.get;
	const projectionVersion = currentPath?.parameters?.find(
		(parameter) =>
			parameter.in === "query" && parameter.name === "projectionVersion",
	);
	if (
		!previousPath ||
		!currentPath ||
		!sameValue(
			previous.paths?.[capabilityPath],
			current.paths?.[capabilityPath],
		) ||
		previous.components?.schemas?.NativeMetadataProjectionV1 === undefined ||
		previous.components?.schemas?.[schema] !== undefined ||
		current.components?.schemas?.[schema] === undefined ||
		!projectionVersion
	)
		return false;
	const addition = {
		parameter: projectionVersion,
		response: currentPath.responses?.["200"],
		schema: current.components.schemas[schema],
	};
	if (
		createHash("sha256").update(JSON.stringify(addition)).digest("hex") !==
		"fa4987bbd00aa25d65ca4f362c6774a8495fc397e406e958a2b3c44e6685fbdf"
	)
		return false;
	const normalized = structuredClone(current);
	normalized.paths[path].get.parameters = normalized.paths[
		path
	].get.parameters.filter(
		(parameter) =>
			!(parameter.in === "query" && parameter.name === "projectionVersion"),
	);
	normalized.paths[path].get.responses["200"] = previousPath.responses["200"];
	delete normalized.components.schemas[schema];
	return sameValue(previous, normalized);
}

// #2206 publishes the Agent version Skill binding and status API additively.
function isSkillHubAgentBindingOpenApiAddition(previous, current) {
	const paths = ["/api/v2/agents/{agentId}/versions/{agentVersion}/skills"];
	const schemas = [
		"SkillHubAgentBindingRequestV1",
		"SkillHubAgentBindingCommandV1",
		"SkillHubAgentBindingResultV1",
		"SkillHubAgentBindingStatusV1",
		"SkillHubAgentBindingStatusResponseV1",
	];
	if (
		paths.some((path) => previous.paths?.[path] !== undefined) ||
		schemas.some((name) => previous.components?.schemas?.[name] !== undefined)
	)
		return false;
	const normalized = structuredClone(current);
	for (const path of paths) delete normalized.paths[path];
	for (const name of schemas) delete normalized.components.schemas[name];
	return sameValue(previous, normalized);
}

// #2903 adds the Owner-only current Agent Version read and lets the binding
// command carry an empty full set (unbind all). Nothing else may change.
function isSkillHubAgentCurrentVersionOpenApiAddition(previous, current) {
	const path = "/api/v2/agents/{agentId}/skills/current-version";
	const schema = "SkillHubAgentCurrentVersionV1";
	const previousBindings =
		previous.components?.schemas?.SkillHubAgentBindingCommandV1?.properties
			?.bindings;
	const currentBindings =
		current.components?.schemas?.SkillHubAgentBindingCommandV1?.properties
			?.bindings;
	if (
		previous.paths?.[path] !== undefined ||
		previous.components?.schemas?.[schema] !== undefined ||
		current.paths?.[path] === undefined ||
		current.components?.schemas?.[schema] === undefined ||
		previousBindings?.minItems !== 1 ||
		currentBindings === undefined ||
		Object.hasOwn(currentBindings, "minItems")
	)
		return false;
	const addition = {
		path: current.paths[path],
		schema: current.components.schemas[schema],
	};
	if (
		createHash("sha256").update(JSON.stringify(addition)).digest("hex") !==
		"7553dcdc7cfdc3745f0f304181d95ce8614afd78a943a5a02e0cd53e7713b82e"
	)
		return false;
	const baseline = structuredClone(previous);
	delete baseline.components.schemas.SkillHubAgentBindingCommandV1.properties
		.bindings.minItems;
	const normalized = structuredClone(current);
	delete normalized.paths[path];
	delete normalized.components.schemas[schema];
	return sameValue(baseline, normalized);
}

// #2214 adds the controlled Provider import entry point. The request contains
// only server-resolved candidate selectors; archive, trust and storage facts
// remain deployment-owned.
function isSkillHubImportOpenApiAddition(previous, current) {
	const paths = ["/api/v2/skills/imports"];
	const schemas = [
		"SkillHubProviderImportRequestV1",
		"SkillHubProviderImportResponseV1",
	];
	if (
		paths.some((path) => previous.paths?.[path] !== undefined) ||
		schemas.some((name) => previous.components?.schemas?.[name] !== undefined)
	)
		return false;
	const addition = {
		paths: Object.fromEntries(
			paths.map((path) => [path, current.paths?.[path]]),
		),
		schemas: Object.fromEntries(
			schemas.map((name) => [name, current.components?.schemas?.[name]]),
		),
	};
	if (
		createHash("sha256").update(JSON.stringify(addition)).digest("hex") !==
		"cd83cfd612b5226914c5ba26fd89d8278fa55c2cfa8a53ffe7088472c05e5cdc"
	)
		return false;
	const normalized = structuredClone(current);
	for (const path of paths) delete normalized.paths[path];
	for (const name of schemas) delete normalized.components.schemas[name];
	return sameValue(previous, normalized);
}

// #2207 publishes the authenticated Skill project management API additively.
function isSkillHubProjectOpenApiAddition(previous, current) {
	const paths = [
		"/api/v2/skills/projects",
		"/api/v2/skills/projects/{projectId}",
	];
	const schemas = [
		"SkillHubProjectCreateV1",
		"SkillHubProjectUpdateV1",
		"SkillHubProjectV1",
		"SkillHubProjectPageV1",
	];
	if (
		paths.some((path) => previous.paths?.[path] !== undefined) ||
		schemas.some((name) => previous.components?.schemas?.[name] !== undefined)
	)
		return false;
	const addition = {
		paths: Object.fromEntries(
			paths.map((path) => [path, current.paths?.[path]]),
		),
		schemas: Object.fromEntries(
			schemas.map((name) => [name, current.components?.schemas?.[name]]),
		),
	};
	if (Object.values(addition.paths).some((path) => path === undefined))
		return false;
	if (Object.values(addition.schemas).some((schema) => schema === undefined))
		return false;
	const normalized = structuredClone(current);
	for (const path of paths) delete normalized.paths[path];
	for (const name of schemas) delete normalized.components.schemas[name];
	return sameValue(previous, normalized);
}

function isSkillHubProjectAndImportOpenApiAddition(previous, current) {
	const paths = [
		"/api/v2/skills/projects",
		"/api/v2/skills/projects/{projectId}",
		"/api/v2/skills/imports",
	];
	const schemas = [
		"SkillHubProjectCreateV1",
		"SkillHubProjectUpdateV1",
		"SkillHubProjectV1",
		"SkillHubProjectPageV1",
		"SkillHubProviderImportRequestV1",
		"SkillHubProviderImportResponseV1",
	];
	if (
		paths.some((path) => previous.paths?.[path] !== undefined) ||
		schemas.some((name) => previous.components?.schemas?.[name] !== undefined)
	)
		return false;
	const addition = {
		paths: Object.fromEntries(
			paths.map((path) => [path, current.paths?.[path]]),
		),
		schemas: Object.fromEntries(
			schemas.map((name) => [name, current.components?.schemas?.[name]]),
		),
	};
	if (Object.values(addition.paths).some((path) => path === undefined))
		return false;
	if (Object.values(addition.schemas).some((schema) => schema === undefined))
		return false;
	const normalized = structuredClone(current);
	for (const path of paths) delete normalized.paths[path];
	for (const name of schemas) delete normalized.components.schemas[name];
	return sameValue(previous, normalized);
}

// #1052 publishes the exact #1027 recent read; every prior document field stays exact.
function isRecentPersonalConversationsV2OpenApiAddition(previous, current) {
	const path = "/api/v2/me/conversations/recent";
	const scheme = current.components?.securitySchemes?.PlatformSession;
	const addition = { path: current.paths?.[path], securityScheme: scheme };
	if (
		previous.paths?.[path] !== undefined ||
		createHash("sha256").update(JSON.stringify(addition)).digest("hex") !==
			"4d30e31df6c7267739b9ebc4b224f07cb384e3147ad2181a9aeba4cdabc75006"
	)
		return false;
	const previousScheme = previous.components?.securitySchemes?.PlatformSession;
	if (previousScheme !== undefined && !sameValue(previousScheme, scheme))
		return false;
	const normalized = structuredClone(current);
	delete normalized.paths[path];
	if (previousScheme === undefined) {
		delete normalized.components.securitySchemes.PlatformSession;
		if (
			previous.components?.securitySchemes === undefined &&
			Object.keys(normalized.components.securitySchemes).length === 0
		)
			delete normalized.components.securitySchemes;
	}
	return sameValue(previous, normalized);
}

// #3379：最近对话按 Agent 降级，只允许 200 响应追加可选的 `unavailableAgentIds`
// （渠道资格无法确认、被省略的 Agent）。删除该字段后须与基线逐字节一致。
const recentUnavailableAgentIdsProperty = {
	items: { minLength: 1, type: "string" },
	maxItems: 100,
	minItems: 1,
	type: "array",
};
function recentPersonalConversationPageSchema(document) {
	return document.paths?.["/api/v2/me/conversations/recent"]?.get?.responses?.[
		"200"
	]?.content?.["application/json"]?.schema;
}
function isRecentUnavailableAgentsOpenApiAddition(previous, current) {
	const before = recentPersonalConversationPageSchema(previous);
	const after = recentPersonalConversationPageSchema(current);
	if (
		!before?.properties ||
		Object.hasOwn(before.properties, "unavailableAgentIds") ||
		!sameValue(
			after?.properties?.unavailableAgentIds,
			recentUnavailableAgentIdsProperty,
		) ||
		after.required?.includes("unavailableAgentIds")
	)
		return false;
	const normalized = structuredClone(current);
	delete recentPersonalConversationPageSchema(normalized).properties
		.unavailableAgentIds;
	return sameValue(previous, normalized);
}

// #440 adds bounded receipt management and Owner-scoped bot setup.
// Keep both hashes: the first is the historical #440 shape before #1935's QR
// branch, while the second is the exact current route set after that addition.
const wecomReceiptOpenApiAdditionHashes = new Set([
	"f5331d7d488eca753adaf413088b91f6050fc07def829902db17494ef7aa49f1",
	"a0d685b8aa834f369ed1e561d2acc5660a644d8f7fb8c113a089670321ef6045",
]);

function isWecomReceiptOpenApiAddition(previous, current) {
	const paths = [
		"/api/v1/wecom/receipts",
		"/api/v1/wecom/receipts/{receiptId}",
		"/api/v1/wecom/receipts/{receiptId}/abandon",
		"/api/v1/agents/{agentId}/wecom-bot",
		"/api/v1/agents/{agentId}/wecom-setup",
		"/api/v1/agents/{agentId}/wecom-setup/{sessionId}",
		"/api/v1/agents/{agentId}/wecom-setup/{sessionId}/cancel",
		"/api/v1/agents/{agentId}/wecom-setup/{sessionId}/credentials",
	];
	if (paths.some((path) => previous.paths?.[path] !== undefined)) return false;
	const addition = Object.fromEntries(
		paths.map((path) => [path, current.paths?.[path]]),
	);
	if (
		!wecomReceiptOpenApiAdditionHashes.has(
			createHash("sha256").update(JSON.stringify(addition)).digest("hex"),
		)
	)
		return false;
	const normalized = structuredClone(current);
	for (const path of paths) delete normalized.paths[path];
	return sameValue(previous, normalized);
}

// #3184：企微回执的受理状态在末尾追加 `new_conversation`（发送者发送 /new）。只允许
// 回执列表与单条回执两个响应里的 status 枚举各追加这一个值，删除后须与基线逐字节一致。
function wecomReceiptSchemas(document) {
	const responses = [
		document.paths?.["/api/v1/wecom/receipts"]?.get?.responses?.["200"],
		document.paths?.["/api/v1/wecom/receipts/{receiptId}"]?.get?.responses?.[
			"200"
		],
	];
	const [list, single] = responses.map(
		(response) => response?.content?.["application/json"]?.schema,
	);
	return [list?.properties?.items?.items, single];
}
function wecomReceiptStatusEnums(document) {
	return wecomReceiptSchemas(document).map(
		(schema) => (schema?.oneOf?.[0] ?? schema)?.properties?.status?.enum,
	);
}
function isWecomReceiptStatusOpenApiAddition(previous, current, status) {
	const before = wecomReceiptStatusEnums(previous);
	const normalized = structuredClone(current);
	const after = wecomReceiptStatusEnums(normalized);
	for (const [index, values] of after.entries()) {
		const old = before[index];
		if (
			!Array.isArray(values) ||
			!Array.isArray(old) ||
			old.includes(status) ||
			!sameValue(values, [...old, status])
		)
			return false;
		values.pop();
	}
	return sameValue(previous, normalized);
}
function isWecomNewConversationReceiptOpenApiAddition(previous, current) {
	return isWecomReceiptStatusOpenApiAddition(
		previous,
		current,
		"new_conversation",
	);
}
// #3227：入站媒体不调用 Agent 时回执状态在末尾追加 `media_rejected`，规则与上面相同。
function isWecomMediaRejectedReceiptOpenApiAddition(previous, current) {
	return isWecomReceiptStatusOpenApiAddition(
		previous,
		current,
		"media_rejected",
	);
}

// #4583: compare older Pilot contracts against the preserved message branch. Only
// the two reviewed complete unions may be unwrapped; later edits are checked normally.
function normalizeWecomBusyCommandReceiptAddition(previous, current) {
	if (
		current.openapi !== "3.1.0" ||
		previous.openapi !== current.openapi ||
		current.info?.title !== "Agent Infra Pilot Browser API" ||
		current.info.version !== "1.0.0" ||
		!isDeepStrictEqual(previous.info, current.info) ||
		wecomReceiptSchemas(previous).some((schema) => schema?.oneOf) ||
		sandboxDigest(wecomReceiptSchemas(current)) !==
			"777e929b8c9f622265666d045deeef3d10fd1672223c2dadf8c6a75b06d422e4"
	)
		return current;
	const normalized = structuredClone(current);
	for (const schema of wecomReceiptSchemas(normalized)) {
		const message = schema.oneOf[0];
		delete schema.type;
		delete schema.oneOf;
		Object.assign(schema, message);
	}
	return normalized;
}

// #440 publishes Owner-managed application setup on the existing browser API.
function isWecomApplicationOpenApiAddition(previous, current) {
	const paths = [
		"/api/v1/agents/{agentId}/wecom-app",
		"/api/v1/agents/{agentId}/wecom-app-setup",
		"/api/v1/agents/{agentId}/wecom-app-setup/{sessionId}",
		"/api/v1/agents/{agentId}/wecom-app-setup/{sessionId}/credentials",
		"/api/v1/agents/{agentId}/wecom-app-setup/{sessionId}/cancel",
	];
	if (paths.some((path) => previous.paths?.[path] !== undefined)) return false;
	const addition = Object.fromEntries(
		paths.map((path) => [path, current.paths?.[path]]),
	);
	if (
		createHash("sha256").update(JSON.stringify(addition)).digest("hex") !==
		"d06bab756ce486299973d81c082e0b88ea18962fba541d10479ed5e428c1b0ef"
	)
		return false;
	const normalized = structuredClone(current);
	for (const path of paths) delete normalized.paths[path];
	return findBreakingChanges(previous, normalized).length === 0;
}

// #1935 adds an optional deployment-approved QR branch to the existing bot setup response.
const wecomLegacyAuthorizationBranchSha256 =
	"b23fbc27698cf8cb1a1af39993346877a8f113a9c24a90c4b5738f1f6b5b2acd";
const wecomQrAuthorizationBranchSha256 =
	"da0cac344f9a9383e5851073f97bf9f6ca0fbf04128e50c5d6f7214e8d9c03eb";

function isWecomQrAuthorizationOpenApiAddition(previous, current) {
	const path = "/api/v1/agents/{agentId}/wecom-setup";
	const previousSchema =
		previous.paths?.[path]?.post?.responses?.["200"]?.content?.[
			"application/json"
		]?.schema;
	const currentSchema =
		current.paths?.[path]?.post?.responses?.["200"]?.content?.[
			"application/json"
		]?.schema;
	if (
		!previousSchema ||
		!currentSchema ||
		currentSchema.type !== "object" ||
		!Array.isArray(currentSchema.oneOf) ||
		currentSchema.oneOf.length !== 2 ||
		createHash("sha256")
			.update(JSON.stringify(previousSchema))
			.digest("hex") !== wecomLegacyAuthorizationBranchSha256 ||
		!isDeepStrictEqual(currentSchema.oneOf[0], previousSchema) ||
		createHash("sha256")
			.update(JSON.stringify(currentSchema.oneOf[1]))
			.digest("hex") !== wecomQrAuthorizationBranchSha256 ||
		!sameValue(Object.keys(currentSchema).sort(), ["oneOf", "type"])
	)
		return false;
	const normalized = structuredClone(current);
	normalized.paths[path].post.responses["200"].content[
		"application/json"
	].schema = previousSchema;
	return sameValue(previous, normalized);
}

// The #481 creation producer already persists these actions. #1572 admits only
// the missing public enum entries; all scope, fields and paths stay identical.
function isAgentCreationAuditActionOpenApiAddition(previous, current) {
	const additions = [
		"api.agent.create.accepted",
		"api.agent.create.replayed",
		"api.agent.create.refused",
		"relay_key.agent_default.replace",
	];
	const before = previous.components?.schemas?.ScopedPlatformAuditActionV1;
	const after = current.components?.schemas?.ScopedPlatformAuditActionV1;
	if (
		!Array.isArray(before?.enum) ||
		!Array.isArray(after?.enum) ||
		additions.some((action) => before.enum.includes(action)) ||
		!sameValue(after.enum, [...before.enum, ...additions])
	)
		return false;
	const normalized = structuredClone(current);
	normalized.components.schemas.ScopedPlatformAuditActionV1.enum =
		structuredClone(before.enum);
	return isDeepStrictEqual(previous, normalized);
}

// #2879 登记 Skill 项目操作与 Agent 默认 Key 读取/候选动作。新增枚举值追加在 replace 之后；
// 用写死 SHA-256 确保任意篡改都会使此门禁失败。
function isAdminAuditActionsRegistration2879OpenApiAddition(previous, current) {
	const additions = [
		"skill.project.create",
		"skill.project.update",
		"skill.project.list",
		"skill.project.read",
		"relay_key.agent_default.read",
		"relay_key.agent_default.candidates",
	];
	const additionsDigest = createHash("sha256")
		.update(JSON.stringify(additions))
		.digest("hex");
	if (
		additionsDigest !==
		"7b1060cf4859fef5c3e99bbf26479ddd487fe52d806269faf569773fe607ffc7"
	)
		return false;
	const before = previous.components?.schemas?.ScopedPlatformAuditActionV1;
	const after = current.components?.schemas?.ScopedPlatformAuditActionV1;
	if (
		!Array.isArray(before?.enum) ||
		!Array.isArray(after?.enum) ||
		additions.some((action) => before.enum.includes(action)) ||
		!sameValue(after.enum, [...before.enum, ...additions])
	)
		return false;
	const normalized = structuredClone(current);
	normalized.components.schemas.ScopedPlatformAuditActionV1.enum =
		structuredClone(before.enum);
	return isDeepStrictEqual(previous, normalized);
}

function isApplicationCredentialAudit3626OpenApiAddition(previous, current) {
	const additions = [
		"application.credential.issued",
		"application.credential.rotated",
		"application.credential.delivery",
		"application.credential.metadata.read",
		"application.credential.revoked",
	];
	const before =
		previous.components?.schemas?.ScopedPlatformAuditActionV1?.enum;
	const after = current.components?.schemas?.ScopedPlatformAuditActionV1?.enum;
	if (
		!Array.isArray(before) ||
		!Array.isArray(after) ||
		additions.some((action) => before.includes(action)) ||
		!sameValue(after, [...before, ...additions])
	)
		return false;
	const normalized = structuredClone(current);
	normalized.components.schemas.ScopedPlatformAuditActionV1.enum =
		structuredClone(before);
	for (const name of [
		"ScopedPlatformAuditProjectionV1",
		"ScopedPlatformAuditProjectionV2",
	]) {
		if (
			previous.components?.schemas?.[name] === undefined &&
			current.components?.schemas?.[name] === undefined
		)
			continue;
		const oldKinds =
			previous.components?.schemas?.[name]?.properties?.subject?.properties
				?.kind?.enum;
		const newKinds =
			normalized.components?.schemas?.[name]?.properties?.subject?.properties
				?.kind?.enum;
		if (
			!Array.isArray(oldKinds) ||
			!Array.isArray(newKinds) ||
			oldKinds.includes("application") ||
			!sameValue(newKinds, [...oldKinds, "application"])
		)
			return false;
		normalized.components.schemas[
			name
		].properties.subject.properties.kind.enum = structuredClone(oldKinds);
	}
	return isDeepStrictEqual(previous, normalized);
}

// #3258 登记企微 /new 开始新会话、会话不可用（#3184）与入站媒体被拒绝（#3241）三个已有写入方的
// 审计动作。新增枚举值追加在 #2879 的动作之后；用写死 SHA-256 确保任意篡改都会使此门禁失败。
function isWecomAuditActionsRegistration3258OpenApiAddition(previous, current) {
	const additions = [
		"wecom.conversation_started",
		"wecom.conversation_unavailable",
		"wecom.media_rejected",
	];
	const additionsDigest = createHash("sha256")
		.update(JSON.stringify(additions))
		.digest("hex");
	if (
		additionsDigest !==
		"657323ffb798475cc3bdb9c11349d0aa08e93034412735e9ef7a7d91b6c5d082"
	)
		return false;
	const before = previous.components?.schemas?.ScopedPlatformAuditActionV1;
	const after = current.components?.schemas?.ScopedPlatformAuditActionV1;
	if (
		!Array.isArray(before?.enum) ||
		!Array.isArray(after?.enum) ||
		additions.some((action) => before.enum.includes(action)) ||
		!sameValue(after.enum, [...before.enum, ...additions])
	)
		return false;
	const normalized = structuredClone(current);
	normalized.components.schemas.ScopedPlatformAuditActionV1.enum =
		structuredClone(before.enum);
	return isDeepStrictEqual(previous, normalized);
}

function isSkillHubAuditActionOpenApiAddition(previous, current) {
	const additions = [
		"skill.version.register",
		"skill.version.review",
		"skill.version.revoke",
		"skill.version.read",
		"skill.version.refused",
	];
	const before = previous.components?.schemas?.ScopedPlatformAuditActionV1;
	const after = current.components?.schemas?.ScopedPlatformAuditActionV1;
	if (
		!Array.isArray(before?.enum) ||
		!Array.isArray(after?.enum) ||
		!sameValue(after.enum, [...additions, ...before.enum])
	)
		return false;
	const normalized = structuredClone(current);
	normalized.components.schemas.ScopedPlatformAuditActionV1.enum =
		structuredClone(before.enum);
	return isDeepStrictEqual(previous, normalized);
}

function isScopedAuditOpenApiAddition(previous, current) {
	const paths = [
		"/api/v1/audit",
		"/api/v1/audit/{auditId}",
		"/api/v3/admin/audit",
		"/api/v3/admin/audit/{auditId}",
	];
	const schemas = [
		"ScopedPlatformAuditActionV1",
		"ScopedPlatformAuditPageV1",
		"ScopedPlatformAuditProjectionV1",
		"ScopedPlatformAuditResultV1",
	];
	if (
		paths.some((path) => previous.paths?.[path] !== undefined) ||
		schemas.some((name) => previous.components?.schemas?.[name] !== undefined)
	)
		return false;
	const addition = {
		paths: Object.fromEntries(
			paths.map((path) => [path, current.paths?.[path]]),
		),
		schemas: Object.fromEntries(
			schemas.map((name) => [name, current.components?.schemas?.[name]]),
		),
	};
	if (
		createHash("sha256").update(JSON.stringify(addition)).digest("hex") !==
		"bf0c18ff1e607bd2049d2b2e764a88aeb01416bb15da8dbd635feac02ad33d42"
	)
		return false;
	const normalized = structuredClone(current);
	for (const path of paths) delete normalized.paths[path];
	for (const name of schemas) delete normalized.components.schemas[name];
	return findBreakingChanges(previous, normalized).length === 0;
}

// #2909 发布带显示名的审计 V2 入口与投影；V1 路径、V1 schema 与其余契约逐字节不变。
// 新增内容（经比较前的统一归一化后）用写死的 SHA-256 固定，任何改动都会使门禁失败。
function isScopedAuditDisplayNameV2OpenApiAddition(previous, current) {
	const paths = [
		"/api/v2/audit",
		"/api/v2/audit/{auditId}",
		"/api/v4/admin/audit",
		"/api/v4/admin/audit/{auditId}",
	];
	const schemas = [
		"ScopedPlatformAuditProjectionV2",
		"ScopedPlatformAuditPageV2",
	];
	if (
		paths.some((path) => previous.paths?.[path] !== undefined) ||
		schemas.some((name) => previous.components?.schemas?.[name] !== undefined)
	)
		return false;
	const addition = {
		paths: Object.fromEntries(
			paths.map((path) => [path, current.paths?.[path]]),
		),
		schemas: Object.fromEntries(
			schemas.map((name) => [name, current.components?.schemas?.[name]]),
		),
	};
	if (
		createHash("sha256")
			.update(
				JSON.stringify(stripLocalToolBoundaryFromHistoricalAddition(addition)),
			)
			.digest("hex") !==
		"80d060a8084126b72578212f6045af70ac0990d56c85b853ede4545d7cf291e2"
	)
		return false;
	const normalized = structuredClone(current);
	for (const path of paths) delete normalized.paths[path];
	for (const name of schemas) delete normalized.components.schemas[name];
	return findBreakingChanges(previous, normalized).length === 0;
}

// #481 documents the actual scoped audit cookie/Bearer entry points only.
function isScopedAuditCredentialSecurityAddition(previous, current) {
	const paths = [
		"/api/v1/audit",
		"/api/v1/audit/{auditId}",
		"/api/v3/admin/audit",
		"/api/v3/admin/audit/{auditId}",
	];
	const schemes = {
		platformApiCredential: { type: "http", scheme: "bearer" },
		PlatformSession: {
			type: "apiKey",
			in: "cookie",
			name: "__Host-platform-session",
		},
	};
	const normalized = structuredClone(current);
	for (const [name, scheme] of Object.entries(schemes)) {
		if (!isDeepStrictEqual(current.components?.securitySchemes?.[name], scheme))
			return false;
		const oldScheme = previous.components?.securitySchemes?.[name];
		if (oldScheme !== undefined && !isDeepStrictEqual(oldScheme, scheme))
			return false;
		if (oldScheme === undefined)
			delete normalized.components.securitySchemes[name];
	}
	if (
		previous.components?.securitySchemes === undefined &&
		Object.keys(normalized.components.securitySchemes).length === 0
	)
		delete normalized.components.securitySchemes;
	for (const path of paths) {
		const own = path.startsWith("/api/v1/");
		const expected = own
			? [{ PlatformSession: [] }, { platformApiCredential: [] }]
			: [{ PlatformSession: [] }];
		const legacy = own ? [{}] : [];
		if (!sameValue(current.paths?.[path]?.get?.security, expected))
			return false;
		const old = previous.paths?.[path]?.get?.security;
		if (previous.paths?.[path] !== undefined && !sameValue(old, legacy))
			return false;
		normalized.paths[path].get.security = legacy;
	}
	return findBreakingChanges(previous, normalized).length === 0;
}

// #1260/#1259 compose the reviewed A-lane OpenAPI additions on current main.
function isA2ParallelModelConfigurationOpenApiAddition(previous, current) {
	const directName = "AgentApiCreationRequestV1";
	const directKey =
		current.components?.schemas?.[directName]?.anyOf?.[0]?.properties
			?.defaultRelayKey;
	const directAdded =
		previous.components?.schemas?.[directName]?.anyOf?.[0]?.properties
			?.defaultRelayKey === undefined &&
		isDeepStrictEqual(directKey, {
			minLength: 1,
			type: "string",
			writeOnly: true,
		});
	const applicationName = "AgentApplicationCreateRequestV2";
	const applicationKey =
		current.components?.schemas?.[applicationName]?.properties?.defaultRelayKey;
	const applicationAdded =
		previous.components?.schemas?.[applicationName]?.properties
			?.defaultRelayKey === undefined &&
		isDeepStrictEqual(applicationKey, {
			minLength: 1,
			type: "string",
			writeOnly: true,
		});
	const readiness =
		current.components?.schemas?.DeploymentTemplateProjectionV2?.properties
			?.readiness;
	const createRevision =
		current.components?.schemas?.AgentApplicationCreateRequestV2?.properties
			?.source?.anyOf?.[0]?.properties?.templateRevision;
	const updateRevision =
		current.components?.schemas?.AgentApplicationUpdateRequestV2?.properties
			?.source?.anyOf?.[0]?.properties?.templateRevision;
	const readinessAddition = { readiness, createRevision, updateRevision };
	const readinessAdded =
		previous.components?.schemas?.DeploymentTemplateProjectionV2?.properties
			?.readiness === undefined &&
		previous.components?.schemas?.AgentApplicationCreateRequestV2?.properties
			?.source?.anyOf?.[0]?.properties?.templateRevision === undefined &&
		previous.components?.schemas?.AgentApplicationUpdateRequestV2?.properties
			?.source?.anyOf?.[0]?.properties?.templateRevision === undefined &&
		createHash("sha256")
			.update(JSON.stringify(readinessAddition))
			.digest("hex") ===
			"4a1caabb7b8190f3cf6362aa915c81048146767d58bd96fdbdda4fe375ad8b16";
	const relayPaths = [
		"/api/v2/agents/{agentId}/default-relay-key",
		"/api/v2/agents/{agentId}/default-relay-key/candidates",
	];
	const relayAddition = Object.fromEntries(
		relayPaths.map((path) => [path, current.paths?.[path]]),
	);
	const relayAdded =
		relayPaths.every((path) => previous.paths?.[path] === undefined) &&
		createHash("sha256").update(JSON.stringify(relayAddition)).digest("hex") ===
			"cb5d42ff2f8ad50c3c85325e38e6f5ff40fdef88e65744033406a2016929f310";
	if (!directAdded && !applicationAdded && !readinessAdded && !relayAdded)
		return false;
	const normalized = structuredClone(current);
	if (directAdded) {
		delete normalized.components.schemas[directName].anyOf[0].properties
			.defaultRelayKey;
	}
	if (applicationAdded) {
		delete normalized.components.schemas[applicationName].properties
			.defaultRelayKey;
	}
	if (readinessAdded) {
		delete normalized.components.schemas.DeploymentTemplateProjectionV2
			.properties.readiness;
		for (const name of [
			"AgentApplicationCreateRequestV2",
			"AgentApplicationUpdateRequestV2",
		])
			delete normalized.components.schemas[name].properties.source.anyOf[0]
				.properties.templateRevision;
	}
	if (relayAdded) {
		for (const path of relayPaths) delete normalized.paths[path];
	}
	return sameValue(previous, normalized);
}

// #1260 adds one write-only create input; every other request and route stays exact.
function isApplicationDefaultRelayKeyV2OpenApiAddition(previous, current) {
	const name = "AgentApplicationCreateRequestV2";
	const previousSchema = previous.components?.schemas?.[name];
	const currentSchema = current.components?.schemas?.[name];
	if (
		previousSchema?.properties?.defaultRelayKey !== undefined ||
		!isDeepStrictEqual(currentSchema?.properties?.defaultRelayKey, {
			minLength: 1,
			type: "string",
			writeOnly: true,
		}) ||
		currentSchema?.required?.includes("defaultRelayKey")
	)
		return false;
	const normalized = structuredClone(current);
	delete normalized.components.schemas[name].properties.defaultRelayKey;
	return sameValue(previous, normalized);
}

// #2421 admits only the three optional fields that let a keyless Agent replace its
// model set together with a re-submitted default Key (configuration update and
// application revision requests).
function isKeylessModelReplacementOpenApiAddition(previous, current) {
	const names = [
		"AgentApplicationUpdateRequestV2",
		"AgentConfigurationUpdateRequestV2",
	];
	const integer = {
		exclusiveMinimum: 0,
		maximum: Number.MAX_SAFE_INTEGER,
		type: "integer",
	};
	const added = {
		defaultRelayKey: {
			maxLength: 8192,
			minLength: 16,
			pattern: "^[\\x21-\\x7e]+$",
			type: "string",
			writeOnly: true,
		},
		expectedConfigurationRevision: integer,
		expectedKeyVersion: { anyOf: [integer, { type: "null" }] },
	};
	const normalized = structuredClone(current);
	for (const name of names) {
		const previousProperties = previous.components?.schemas?.[name]?.properties;
		const currentSchema = current.components?.schemas?.[name];
		if (!previousProperties || !currentSchema?.properties) return false;
		for (const [property, definition] of Object.entries(added)) {
			if (
				previousProperties[property] !== undefined ||
				currentSchema.required?.includes(property) ||
				!isDeepStrictEqual(currentSchema.properties[property], definition)
			)
				return false;
			delete normalized.components.schemas[name].properties[property];
		}
	}
	return sameValue(previous, normalized);
}

// #2612 adds the saved-Key read projection and a credential-free, version-bound
// configuration update branch. Strip those additive branches before comparing
// the historical V2 contract.
function isModelDisplayCandidatesOpenApiAddition(previous, current) {
	const path = "/api/v2/agents/{agentId}/default-relay-key/display-candidates";
	if (
		previous.paths?.[path] !== undefined ||
		current.paths?.[path] === undefined
	)
		return false;
	if (
		createHash("sha256")
			.update(JSON.stringify(current.paths?.[path]))
			.digest("hex") !==
		"652cd90088a9852a524d4b0ca0fc711a3b1288b6d92111acd43f7243c3519e20"
	)
		return false;
	const oldPath = "/api/v2/agents/{agentId}/default-relay-key/candidates";
	for (const method of ["get", "post"]) {
		if (
			previous.paths?.[oldPath]?.[method] !== undefined &&
			!sameValue(
				previous.paths[oldPath][method],
				current.paths?.[oldPath]?.[method],
			)
		)
			return false;
	}
	const normalized = structuredClone(current);
	delete normalized.paths[path];
	return findBreakingChanges(previous, normalized).length === 0;
}

function isSavedKeyCandidateOpenApiAddition(previous, current) {
	const normalized = structuredClone(current);
	const savedPath =
		normalized.paths?.["/api/v2/agents/{agentId}/configuration/saved-model"];
	if (!savedPath?.put?.requestBody?.content?.["application/json"]?.schema)
		return false;
	const v4 = savedPath.put.requestBody.content["application/json"].schema;
	if (v4.properties?.expectedKeyVersion === undefined) return false;
	delete normalized.paths["/api/v2/agents/{agentId}/configuration/saved-model"];
	const path = "/api/v2/agents/{agentId}/default-relay-key/candidates";
	if (normalized.paths?.[path]?.get === undefined) return false;
	delete normalized.paths[path].get;
	delete normalized.components.schemas.AgentConfigurationUpdateRequestV4;
	delete normalized.components.schemas.AgentDefaultRelayKeySavedCandidatesV1;
	return sameValue(previous, normalized);
}

// #1260 adds the same write-only key input to direct Agent creation custom requests.
function isAgentDefaultRelayKeyInputOpenApiAddition(previous, current) {
	const name = "AgentApiCreationRequestV1";
	const previousSchema = previous.components?.schemas?.[name];
	const currentSchema = current.components?.schemas?.[name];
	const previousInput = previousSchema?.anyOf?.[0]?.properties?.defaultRelayKey;
	const currentInput = currentSchema?.anyOf?.[0]?.properties?.defaultRelayKey;
	if (
		previousInput !== undefined ||
		!isDeepStrictEqual(currentInput, {
			minLength: 1,
			type: "string",
			writeOnly: true,
		})
	)
		return false;
	const normalized = structuredClone(current);
	delete normalized.components.schemas[name].anyOf[0].properties
		.defaultRelayKey;
	return sameValue(previous, normalized);
}

// #1260 admits only these exact session-bound default Key operations.
function isAgentDefaultRelayClearOpenApiAddition(previous, current) {
	const path = "/api/v2/agents/{agentId}/default-relay-key";
	const operation = current.paths?.[path]?.delete;
	if (
		!operation ||
		previous.paths?.[path]?.delete !== undefined ||
		createHash("sha256").update(JSON.stringify(operation)).digest("hex") !==
			"de93aafd4d934eb07e3716b1d53b969d1d57aaf1faf8008003e2cd4185d07e9f"
	)
		return false;
	const normalized = structuredClone(current);
	delete normalized.paths[path].delete;
	return findBreakingChanges(previous, normalized).length === 0;
}

function isAgentDefaultRelayKeyV2OpenApiAddition(previous, current) {
	const paths = [
		"/api/v2/agents/{agentId}/default-relay-key",
		"/api/v2/agents/{agentId}/default-relay-key/candidates",
	];
	if (paths.some((path) => previous.paths?.[path] !== undefined)) return false;
	const addition = Object.fromEntries(
		paths.map((path) => [path, current.paths?.[path]]),
	);
	if (
		createHash("sha256").update(JSON.stringify(addition)).digest("hex") !==
		"cb5d42ff2f8ad50c3c85325e38e6f5ff40fdef88e65744033406a2016929f310"
	)
		return false;
	const normalized = structuredClone(current);
	for (const path of paths) delete normalized.paths[path];
	return sameValue(previous, normalized);
}

// #1060 extends only the canonical audit action at its existing schema locations.
// #3625 permits only the personal identity read and the pinned single-Agent auth addition.
function isPersonalApiIdentityReadAddition(previous, current) {
	const normalized = structuredClone(current);
	const action = "api.credential.identity.read";
	const oldActions =
		previous.components?.schemas?.ScopedPlatformAuditActionV1?.enum;
	const newActions =
		normalized.components?.schemas?.ScopedPlatformAuditActionV1?.enum;
	if (oldActions && newActions) {
		if (
			oldActions.includes(action) ||
			newActions.filter((value) => value === action).length !== 1
		)
			return false;
		normalized.components.schemas.ScopedPlatformAuditActionV1.enum =
			newActions.filter((value) => value !== action);
		return sameValue(previous, normalized);
	}
	const path = "/api/v2/me/api-identity";
	const agentPath = "/api/v2/agents/{agentId}";
	if (
		previous.paths?.[path] ||
		previous.components?.schemas?.PersonalApiIdentityV1 ||
		!previous.paths?.[agentPath]?.get ||
		previous.paths[agentPath].get.security !== undefined ||
		previous.paths[agentPath].get.description !== undefined
	)
		return false;
	const addition = {
		path: current.paths?.[path],
		schema: current.components?.schemas?.PersonalApiIdentityV1,
		read: current.paths?.[agentPath]?.get,
	};
	if (
		createHash("sha256").update(JSON.stringify(addition)).digest("hex") !==
		"aae6375ece0b26ff9c49b864cd806974389df47c5b3b7254d60ae9684df9635f"
	)
		return false;
	delete normalized.paths[path];
	delete normalized.components.schemas.PersonalApiIdentityV1;
	delete normalized.paths[agentPath].get.security;
	delete normalized.paths[agentPath].get.description;
	return sameValue(previous, normalized);
}

function withoutPersonalApiAgentReadAudit(previous, current) {
	const normalized = structuredClone(current);
	let additions = 0;
	const digest = (value) =>
		createHash("sha256").update(JSON.stringify(value)).digest("hex");
	function normalize(oldValue, newValue) {
		if (
			!oldValue ||
			!newValue ||
			typeof oldValue !== "object" ||
			typeof newValue !== "object"
		)
			return;
		if (
			Array.isArray(oldValue.enum) &&
			Array.isArray(newValue.enum) &&
			digest(oldValue.enum) ===
				"a6aecc0649885bcee5c2a40342a9b6a4adff5c4f66e7022e5d6f2233bed8dc85" &&
			digest(newValue.enum) ===
				"f5a1dca74b127815a080d4c3f30e16fd897ad6be5b31fae6f811353778081b5e"
		) {
			newValue.enum = structuredClone(oldValue.enum);
			additions += 1;
		}
		for (const key of Object.keys(oldValue))
			normalize(oldValue[key], newValue[key]);
	}
	normalize(previous, normalized);
	return additions > 0 ? normalized : undefined;
}

function isPersonalApiAgentReadAuditOpenApiAddition(previous, current) {
	const normalized = withoutPersonalApiAgentReadAudit(previous, current);
	return normalized !== undefined && sameValue(previous, normalized);
}

// Preserve the #1059 guard and compose its exact addition with this read slice.
function isPersonalApiAgentReadV2OpenApiAddition(previous, current) {
	const path = "/api/v2/agents";
	const previousRead = previous.paths?.[path]?.get;
	const currentRead = current.paths?.[path]?.get;
	if (
		!previousRead ||
		!currentRead ||
		previousRead.security !== undefined ||
		previousRead.description !== undefined ||
		previous.components?.securitySchemes?.platformApiCredential !== undefined
	)
		return false;
	const addition = {
		security: current.components?.securitySchemes?.platformApiCredential,
		agentRead: {
			security: currentRead.security,
			description: currentRead.description,
		},
	};
	if (
		createHash("sha256").update(JSON.stringify(addition)).digest("hex") !==
		"32fc47a11f0ef7eabc2b68b4c50d2c8965ac10d7e674b681fb0ecc8f1df17954"
	)
		return false;
	const normalized = structuredClone(current);
	delete normalized.paths[path].get.security;
	delete normalized.paths[path].get.description;
	delete normalized.components.securitySchemes.platformApiCredential;
	const baseline =
		withoutPersonalApiAgentReadAudit(previous, normalized) ?? normalized;
	return (
		sameValue(previous, baseline) ||
		isPersonalApiCredentialV2OpenApiAddition(previous, baseline)
	);
}

// #1089 extends only the existing canonical V1 audit enum.
function isPersonalRelayKeyAuditOpenApiAddition(previous, current) {
	const oldAction = previous.components?.schemas?.ScopedPlatformAuditActionV1;
	const newAction = current.components?.schemas?.ScopedPlatformAuditActionV1;
	const digest = (value) =>
		createHash("sha256").update(JSON.stringify(value)).digest("hex");
	if (
		!Array.isArray(oldAction?.enum) ||
		!Array.isArray(newAction?.enum) ||
		![
			"a6aecc0649885bcee5c2a40342a9b6a4adff5c4f66e7022e5d6f2233bed8dc85",
			"f5a1dca74b127815a080d4c3f30e16fd897ad6be5b31fae6f811353778081b5e",
		].includes(digest(oldAction.enum)) ||
		digest(newAction.enum) !==
			"d946b62e4f34078c1f3569524d09a09ce7a68e108cbeda06d255527e47e71ac9"
	)
		return false;
	const normalized = structuredClone(current);
	normalized.components.schemas.ScopedPlatformAuditActionV1.enum =
		newAction.enum.filter(
			(action) =>
				![
					"relay_key.personal.read",
					"relay_key.personal.replace",
					"relay_key.personal.revoke",
				].includes(action),
		);
	// The remaining #1060 addition must still pass its original exact guard.
	return findBreakingChanges(previous, normalized).length === 0;
}

// #1089 admits exactly the browser-owned Key path, three closed schemas and session scheme.
function isPersonalRelayKeyV2OpenApiAddition(previous, current) {
	const path = "/api/v2/me/relay-key";
	const names = [
		"PersonalRelayKeyStateV1",
		"PersonalRelayKeyReplaceRequestV1",
		"PersonalRelayKeyRevokeRequestV1",
	];
	if (
		previous.paths?.[path] !== undefined ||
		names.some((name) => previous.components?.schemas?.[name] !== undefined)
	)
		return false;
	const security = {
		PlatformSession: current.components?.securitySchemes?.PlatformSession,
	};
	const previousSession = previous.components?.securitySchemes?.PlatformSession;
	if (
		previousSession !== undefined &&
		!sameValue(previousSession, security.PlatformSession)
	)
		return false;
	const addition = {
		paths: { [path]: current.paths?.[path] },
		schemas: Object.fromEntries(
			names.map((name) => [name, current.components?.schemas?.[name]]),
		),
		security,
	};
	if (
		createHash("sha256").update(JSON.stringify(addition)).digest("hex") !==
		"f7c4d58dc9cfdd02792216bb617e4522ca0a8a8fe85ab2f4d2398a25887d6c95"
	)
		return false;
	const normalized = structuredClone(current);
	delete normalized.paths[path];
	for (const name of names) delete normalized.components.schemas[name];
	// Keep the session scheme: only existing pinned admissions may introduce it.
	return findBreakingChanges(previous, normalized).length === 0;
}

// #1037 GET slice: only the exact metadata read, two schemas and read audit action.
function isPersonalCredentialListOpenApiAddition(previous, current) {
	const path = "/api/v2/me/api-credentials";
	const names = [
		"PersonalApiCredentialListQueryV1",
		"PersonalApiCredentialPageV1",
	];
	if (
		previous.paths?.[path]?.get !== undefined ||
		names.some((name) => previous.components?.schemas?.[name] !== undefined)
	)
		return false;
	const addition = {
		get: current.paths?.[path]?.get,
		schemas: Object.fromEntries(
			names
				.filter((name) => current.components?.schemas?.[name] !== undefined)
				.map((name) => [name, current.components.schemas[name]]),
		),
		audit: current.components?.schemas?.ScopedPlatformAuditActionV1,
	};
	const fingerprint = createHash("sha256")
		.update(JSON.stringify(addition))
		.digest("hex");
	if (
		![
			"a0900c9a7aea8b1a7142081b2d733cca4e92030f66d93bf81c76993096503131",
			"5d170cf871a434be99dff5f43a54c362ab26e25b2d87714041e506c1429d5962",
		].includes(fingerprint)
	)
		return false;
	const normalized = structuredClone(current);
	if (normalized.paths?.[path]) delete normalized.paths[path].get;
	for (const name of names) delete normalized.components.schemas[name];
	const actions = normalized.components.schemas.ScopedPlatformAuditActionV1;
	if (actions?.enum)
		actions.enum = actions.enum.filter(
			(action) => action !== "api.credential.metadata.read",
		);
	return findBreakingChanges(previous, normalized).length === 0;
}

// #1037 PATCH slice: only exact narrowing, two schemas and the narrowed audit action.
function isPersonalCredentialNarrowOpenApiAddition(previous, current) {
	const path = "/api/v2/me/api-credentials/{credentialId}";
	const names = [
		"PersonalApiCredentialNarrowRequestV1",
		"PersonalApiCredentialNarrowResponseV1",
	];
	if (
		previous.paths?.[path]?.patch !== undefined ||
		names.some((name) => previous.components?.schemas?.[name] !== undefined)
	)
		return false;
	const addition = {
		patch: current.paths?.[path]?.patch,
		schemas: Object.fromEntries(
			names
				.filter((name) => current.components?.schemas?.[name] !== undefined)
				.map((name) => [name, current.components.schemas[name]]),
		),
		audit: current.components?.schemas?.ScopedPlatformAuditActionV1,
	};
	const fingerprint = createHash("sha256")
		.update(JSON.stringify(addition))
		.digest("hex");
	if (
		![
			"857ae40bc4d5554d93a19ca415ebfda2a8f458ef0f2be854376536809bcc0cf5",
			"bf36bbcb1a655389800b6629fe243efee02a9aaca6cf46db5be7c8fb9753b195",
		].includes(fingerprint)
	)
		return false;
	const normalized = structuredClone(current);
	if (normalized.paths?.[path]) delete normalized.paths[path].patch;
	for (const name of names) delete normalized.components.schemas[name];
	const actions = normalized.components.schemas.ScopedPlatformAuditActionV1;
	if (actions?.enum)
		actions.enum = actions.enum.filter(
			(action) => action !== "api.credential.narrowed",
		);
	return findBreakingChanges(previous, normalized).length === 0;
}

// #484 names the known credential object; every other contract field stays exact.
function isKnownCredentialAuditSubjectAddition(previous, current) {
	const kinds = [
		"agent_application",
		"agent",
		"secret",
		"secret_key",
		"grant",
		"unknown",
		"conversation",
		"execution",
		"configuration",
	];
	const subject = (document) =>
		document.components?.schemas?.ScopedPlatformAuditProjectionV1?.properties
			?.subject?.properties?.kind;
	const oldKind = subject(previous);
	if (
		(oldKind !== undefined && !sameValue(oldKind.enum, kinds)) ||
		!sameValue(subject(current)?.enum, [...kinds, "api_credential"])
	)
		return false;
	const normalized = structuredClone(current);
	subject(normalized).enum = kinds;
	return findBreakingChanges(previous, normalized).length === 0;
}

// #1270 admits only the pinned server-resolved capability; old contracts stay exact.
function isConnectionCapabilityOpenApiAddition(previous, current) {
	const path = "/api/v1/connection/capability";
	const name = "ConnectionCapabilityProjectionV1";
	if (
		previous.paths?.[path] !== undefined ||
		previous.components?.schemas?.[name] !== undefined
	)
		return false;
	const addition = {
		path: current.paths?.[path],
		schema: current.components?.schemas?.[name],
	};
	const additionForHash = structuredClone(addition);
	const available = additionForHash.schema?.oneOf?.find(
		(option) => option.properties?.status?.const === "available",
	);
	delete available?.properties?.webPath;
	if (Array.isArray(available?.required))
		available.required = available.required.filter(
			(field) => field !== "webPath",
		);
	if (
		createHash("sha256")
			.update(JSON.stringify(additionForHash))
			.digest("hex") !==
		"e1e46d38ed8749051748bbb54abfdd6674051907aa237dd38eae022ff63e9326"
	)
		return false;
	const normalized = structuredClone(current);
	delete normalized.paths[path];
	delete normalized.components.schemas[name];
	return findBreakingChanges(previous, normalized).length === 0;
}

// #851 keeps the existing MCP capability contract compatible while adding the
// independently approved browser-console path used by Platform Web.
function isConnectionCapabilityWebPathAddition(previous, current) {
	const name = "ConnectionCapabilityProjectionV1";
	const before = previous.components?.schemas?.[name];
	const after = current.components?.schemas?.[name];
	const available = (schema) =>
		schema?.oneOf?.find(
			(option) => option.properties?.status?.const === "available",
		);
	const beforeAvailable = available(before);
	const afterAvailable = available(after);
	if (
		before === undefined ||
		after === undefined ||
		beforeAvailable?.properties?.webPath !== undefined ||
		afterAvailable?.properties?.webPath === undefined
	)
		return false;
	const normalized = structuredClone(current);
	const normalizedAvailable = available(normalized.components.schemas[name]);
	delete normalizedAvailable.properties.webPath;
	normalizedAvailable.required = normalizedAvailable.required.filter(
		(name) => name !== "webPath",
	);
	return findBreakingChanges(previous, normalized).length === 0;
}

// #481 use authority is an exact additive path and four bounded audit actions.
function isAgentApplicationUseGrantOpenApiAddition(previous, current) {
	const actions = [
		"api.agent.use.granted",
		"api.agent.use.revoked",
		"api.agent.use.replayed",
		"api.agent.use.refused",
	];
	const path =
		"/api/v2/agents/{agentId}/application-use-grants/{applicationId}";
	const normalized = structuredClone(current);
	const oldActions =
		previous.components?.schemas?.ScopedPlatformAuditActionV1?.enum;
	const newActions =
		normalized.components?.schemas?.ScopedPlatformAuditActionV1?.enum;
	let changed = false;
	if (
		Array.isArray(oldActions) &&
		Array.isArray(newActions) &&
		actions.every(
			(action) => !oldActions.includes(action) && newActions.includes(action),
		)
	) {
		normalized.components.schemas.ScopedPlatformAuditActionV1.enum =
			newActions.filter((action) => !actions.includes(action));
		changed = true;
	}
	if (
		previous.paths?.[path] === undefined &&
		current.paths?.[path] !== undefined
	) {
		if (
			createHash("sha256")
				.update(JSON.stringify(current.paths[path]))
				.digest("hex") !==
			"db2b2515a54f13a66a7fb6b615a7f653f08b5cb2c632a2e3e0cfdeb377f178da"
		)
			return false;
		delete normalized.paths[path];
		changed = true;
	}
	return changed && findBreakingChanges(previous, normalized).length === 0;
}

// #1111 admits only the browser Owner user-use revoke operation and its schemas.
function isAgentUserUseRevokeOpenApiAddition(previous, current) {
	const path = "/api/v2/agents/{agentId}/api-use-grants/{userId}";
	const schemas = [
		"AgentUserUseRevokeRequestV1",
		"AgentUserUseRevokeResponseV1",
	];
	if (
		previous.paths?.[path] !== undefined ||
		schemas.some((name) => previous.components?.schemas?.[name] !== undefined)
	)
		return false;
	const addition = {
		paths: { [path]: current.paths?.[path] },
		schemas: Object.fromEntries(
			schemas.map((name) => [name, current.components?.schemas?.[name]]),
		),
	};
	if (
		createHash("sha256").update(JSON.stringify(addition)).digest("hex") !==
		"dbd33b71470eeac957b6ae9436effe45fc68c8b822b03edd3097dd10b8541d83"
	)
		return false;
	const normalized = structuredClone(current);
	delete normalized.paths[path];
	for (const name of schemas) delete normalized.components.schemas[name];
	return sameValue(previous, normalized);
}

// #1084 admits only the additive Owner user-use grant method and its schemas.
function isAgentUserUseGrantOpenApiAddition(previous, current) {
	const path = "/api/v2/agents/{agentId}/api-use-grants/{userId}";
	const schemas = ["AgentUserUseGrantRequestV1", "AgentUserUseGrantResponseV1"];
	if (
		previous.paths?.[path]?.put !== undefined ||
		schemas.some((name) => previous.components?.schemas?.[name] !== undefined)
	)
		return false;
	const addition = {
		paths: { [path]: { put: current.paths?.[path]?.put } },
		schemas: Object.fromEntries(
			schemas.map((name) => [name, current.components?.schemas?.[name]]),
		),
	};
	if (
		createHash("sha256").update(JSON.stringify(addition)).digest("hex") !==
		"f46a4f608dc9ab4c58aa71df467542f5bc02ead2d1c60061bfcb259fe7ede9bb"
	)
		return false;
	const normalized = structuredClone(current);
	delete normalized.paths[path].put;
	for (const name of schemas) delete normalized.components.schemas[name];
	return sameValue(previous, normalized);
}

// #2759 只接受 Owner 给用户授予 / 撤销 API 管理权这一组新增路径与组件，其余契约必须完全不变。
function isAgentUserManageGrantOpenApiAddition(previous, current) {
	const path = "/api/v2/agents/{agentId}/api-manage-grants/{userId}";
	const schemas = [
		"AgentUserManageGrantRequestV1",
		"AgentUserManageGrantResponseV1",
		"AgentUserManageRevokeRequestV1",
		"AgentUserManageRevokeResponseV1",
	];
	if (
		previous.paths?.[path] !== undefined ||
		schemas.some((name) => previous.components?.schemas?.[name] !== undefined)
	)
		return false;
	const addition = {
		paths: { [path]: current.paths?.[path] },
		schemas: Object.fromEntries(
			schemas.map((name) => [name, current.components?.schemas?.[name]]),
		),
	};
	if (
		createHash("sha256").update(JSON.stringify(addition)).digest("hex") !==
		"9d318eeeffd58469a1d8af9e0c16401932ac1f6aa17150da83817081b6cc1c02"
	)
		return false;
	const normalized = structuredClone(current);
	delete normalized.paths[path];
	for (const name of schemas) delete normalized.components.schemas[name];
	return sameValue(previous, normalized);
}

// #481 admits only this exact machine/personal lifecycle contract and its audit variants.
function isAgentApiManagementOpenApiAddition(previous, current) {
	const actions = [
		"api.agent.state.read",
		"api.agent.manager.granted",
		"api.agent.manager.revoked",
		"api.agent.manager.replayed",
		"api.agent.lifecycle.refused",
		"api.agent.manager.refused",
		"api.agent.state.refused",
	];
	const paths = [
		"/api/v2/agents/{agentId}/state",
		"/api/v2/agents/{agentId}/commands",
		"/api/v2/agents/{agentId}/application-managers/{applicationId}",
	];
	const names = [
		"AgentApiLifecycleRequestV1",
		"AgentApiLifecycleResponseV1",
		"AgentApiStateResponseV1",
		"AgentApplicationManagerRequestV1",
		"AgentApplicationManagerResponseV1",
		"PlatformAuditProjectionV2",
	];
	const normalized = structuredClone(current);
	// Keep the original #481 addition pinned while allowing the later #2389
	// additive failure details to be reviewed by its own guard.
	const stateSchema = normalized.components.schemas.AgentApiStateResponseV1;
	if (
		stateSchema?.properties?.failureCode !== undefined ||
		stateSchema?.properties?.failureReason !== undefined
	) {
		if (!isAgentApiStateFailureReasonShape(stateSchema)) return false;
		delete stateSchema.properties.failureCode;
		delete stateSchema.properties.failureReason;
	}
	const oldActions =
		previous.components?.schemas?.ScopedPlatformAuditActionV1?.enum;
	const newActions =
		normalized.components?.schemas?.ScopedPlatformAuditActionV1?.enum;
	let changed = false;
	if (
		Array.isArray(oldActions) &&
		Array.isArray(newActions) &&
		actions.every(
			(action) => !oldActions.includes(action) && newActions.includes(action),
		)
	) {
		normalized.components.schemas.ScopedPlatformAuditActionV1.enum =
			newActions.filter((action) => !actions.includes(action));
		changed = true;
	}
	if (
		paths.every(
			(path) =>
				previous.paths?.[path] === undefined &&
				current.paths?.[path] !== undefined,
		)
	) {
		const addition = {
			paths: Object.fromEntries(
				paths.map((path) => [path, normalized.paths[path]]),
			),
			schemas: Object.fromEntries(
				names.map((name) => [name, normalized.components?.schemas?.[name]]),
			),
		};
		if (
			createHash("sha256").update(JSON.stringify(addition)).digest("hex") !==
			"80e3f923b7ae47b750d14dd895c2be132d76c2dcc65ed8f9bb9e586698b0beb8"
		)
			return false;
		for (const path of paths) delete normalized.paths[path];
		for (const name of names.slice(0, -1)) {
			if (previous.components?.schemas?.[name] !== undefined) return false;
			delete normalized.components.schemas[name];
		}
		const audit = normalized.components.schemas.PlatformAuditProjectionV2;
		audit.properties.actor.anyOf = audit.properties.actor.anyOf.filter(
			(actor) =>
				!["application", "unknown"].includes(actor.properties?.kind?.const),
		);
		audit.properties.subjectType.enum =
			audit.properties.subjectType.enum.filter((kind) => kind !== "unknown");
		changed = true;
	}
	return changed && sameValue(previous, normalized);
}

function isAgentApiStateFailureReasonShape(schema) {
	if (
		!schema ||
		schema.required?.includes("failureCode") ||
		schema.required?.includes("failureReason")
	)
		return false;
	return (
		isDeepStrictEqual(schema.properties?.failureCode, {
			enum: [
				"creation_not_ready",
				"health_check_failed",
				"workload_unavailable",
				"reconciliation_failed",
			],
			type: "string",
		}) &&
		isDeepStrictEqual(schema.properties?.failureReason, {
			maxLength: 128,
			minLength: 1,
			pattern: "^[A-Za-z0-9 .,:'-]+$",
			type: "string",
		})
	);
}

// #2389 adds bounded, sanitized failure details to the existing Agent state read.
function isAgentApiStateFailureReasonOpenApiAddition(previous, current) {
	const name = "AgentApiStateResponseV1";
	const before = previous.components?.schemas?.[name];
	const after = current.components?.schemas?.[name];
	if (!before || !after) return false;
	if (
		before.properties?.failureCode !== undefined ||
		before.properties?.failureReason !== undefined ||
		!isAgentApiStateFailureReasonShape(after)
	)
		return false;
	const normalized = structuredClone(current);
	delete normalized.components.schemas[name].properties.failureCode;
	delete normalized.components.schemas[name].properties.failureReason;
	return sameValue(previous, normalized);
}

// #1259 adds only optional readiness metadata and the displayed selection revision.
function isTemplateReadinessV2OpenApiAddition(previous, current) {
	const schemas = current.components?.schemas;
	const addition = {
		readiness: schemas?.DeploymentTemplateProjectionV2?.properties?.readiness,
		createRevision:
			schemas?.AgentApplicationCreateRequestV2?.properties?.source?.anyOf?.[0]
				?.properties?.templateRevision,
		updateRevision:
			schemas?.AgentApplicationUpdateRequestV2?.properties?.source?.anyOf?.[0]
				?.properties?.templateRevision,
	};
	if (
		createHash("sha256").update(JSON.stringify(addition)).digest("hex") !==
		"4a1caabb7b8190f3cf6362aa915c81048146767d58bd96fdbdda4fe375ad8b16"
	)
		return false;
	const normalized = structuredClone(current);
	delete normalized.components.schemas.DeploymentTemplateProjectionV2.properties
		.readiness;
	for (const name of [
		"AgentApplicationCreateRequestV2",
		"AgentApplicationUpdateRequestV2",
	])
		delete normalized.components.schemas[name].properties.source.anyOf[0]
			.properties.templateRevision;
	return sameValue(previous, normalized);
}

// #481 adds the credential-authenticated direct Agent creation contract beside
// the existing browser Agent list path.
function isAgentApiCreationOpenApiAddition(previous, current) {
	const path = "/api/v2/agents";
	const names = ["AgentApiCreationRequestV1", "AgentApiCreationResponseV1"];
	if (
		previous.paths?.[path]?.post !== undefined ||
		current.paths?.[path]?.post === undefined ||
		names.some(
			(name) =>
				previous.components?.schemas?.[name] !== undefined ||
				current.components?.schemas?.[name] === undefined,
		)
	)
		return false;
	const normalized = structuredClone(current);
	const directSchema = normalized.components.schemas.AgentApiCreationRequestV1;
	const defaultRelayKey = directSchema.anyOf?.[0]?.properties?.defaultRelayKey;
	if (
		defaultRelayKey !== undefined &&
		!isDeepStrictEqual(defaultRelayKey, {
			minLength: 1,
			type: "string",
			writeOnly: true,
		})
	)
		return false;
	if (
		previous.components?.schemas?.AgentApiCreationRequestV1?.anyOf?.[0]
			?.properties?.defaultRelayKey !== undefined &&
		!isDeepStrictEqual(
			previous.components.schemas.AgentApiCreationRequestV1.anyOf[0].properties
				.defaultRelayKey,
			defaultRelayKey,
		)
	)
		return false;
	if (defaultRelayKey !== undefined)
		delete directSchema.anyOf[0].properties.defaultRelayKey;
	const addition = {
		path: { post: normalized.paths[path].post },
		schemas: Object.fromEntries(
			names.map((name) => [name, normalized.components.schemas[name]]),
		),
	};
	if (
		createHash("sha256").update(JSON.stringify(addition)).digest("hex") !==
		"5605586625e0634b7344bbceb4bae9b41b48e56bb5a38457dc2d5b003e136a86"
	)
		return false;
	delete normalized.paths[path].post;
	for (const name of names) delete normalized.components.schemas[name];
	return findBreakingChanges(previous, normalized).length === 0;
}

// #1494 adds optional verified Skill metadata to Runtime capabilities.
function isRuntimeSkillCapabilityOpenApiAddition(previous, current) {
	const previousSchemas = previous.components?.schemas;
	if (previousSchemas?.RuntimeSkillCapabilityV1 !== undefined) return false;
	const currentSchemas = current.components?.schemas;
	const isHost = currentSchemas?.RuntimeCapabilitiesV1 !== undefined;
	const projectionName = currentSchemas?.AgentProjectionV1
		? "AgentProjectionV1"
		: currentSchemas?.AgentProjectionV2
			? "AgentProjectionV2"
			: undefined;
	const oldCapabilities = isHost
		? previousSchemas?.RuntimeCapabilitiesV1
		: projectionName !== undefined
			? previousSchemas?.[projectionName]?.properties?.capabilities
			: previousSchemas?.WorkloadReadinessResponseV1?.properties?.capabilities;
	const newCapabilities = isHost
		? currentSchemas.RuntimeCapabilitiesV1
		: projectionName !== undefined
			? currentSchemas[projectionName]?.properties?.capabilities
			: currentSchemas?.WorkloadReadinessResponseV1?.properties?.capabilities;
	if (
		oldCapabilities === undefined ||
		oldCapabilities.properties?.skills !== undefined ||
		newCapabilities?.properties?.skills === undefined
	)
		return false;
	const addition = {
		skills: newCapabilities.properties.skills,
		...(isHost ? { definition: currentSchemas.RuntimeSkillCapabilityV1 } : {}),
	};
	const expectedDigest = isHost
		? "3e354b1142891161f39da6b1668873acd62f36b6f56a81f2c1ba440734976ee0"
		: "f677042fd2ebf9e3969365c59461a698e76ce511e764a6ffff743edfa1fb76ff";
	if (
		createHash("sha256").update(JSON.stringify(addition)).digest("hex") !==
		expectedDigest
	)
		return false;
	const normalized = structuredClone(current);
	const normalizedSchemas = normalized.components.schemas;
	const capabilities = normalizedSchemas.RuntimeCapabilitiesV1;
	const readiness = normalizedSchemas.WorkloadReadinessResponseV1;
	const projection =
		normalizedSchemas.AgentProjectionV1 ?? normalizedSchemas.AgentProjectionV2;
	const capabilitySchema =
		capabilities ??
		readiness?.properties?.capabilities ??
		projection?.properties?.capabilities;
	const skillContainer = capabilitySchema?.properties;
	if (skillContainer?.skills === undefined) return false;
	delete skillContainer.skills;
	delete normalized.components.schemas.RuntimeSkillCapabilityV1;
	return sameValue(previous, normalized);
}

// #2036 adds the RuntimeHost consumer for the mounted Skill directory. The
// grant command, two read-only operations and their strict schemas are a
// single versioned addition; removing them must reproduce the prior artifact.
function isRuntimeSkillHostReadOpenApiAddition(previous, current) {
	const commandSchema = "ExecutionGrantCommandV1";
	const command = "skills.read";
	const paths = [
		"/internal/runtime/v1/skills",
		"/internal/runtime/v1/skills/resources",
	];
	const schemas = [
		"RuntimeSkillDirectoryRequestV1",
		"RuntimeSkillDirectoryEntryV1",
		"RuntimeSkillDirectoryResponseV1",
		"RuntimeSkillResourceReadRequestV1",
		"RuntimeSkillResourceReadResponseV1",
	];
	if (
		previous.paths?.[paths[0]] !== undefined &&
		previous.paths?.[paths[1]] !== undefined &&
		schemas.every((name) => previous.components?.schemas?.[name] !== undefined)
	) {
		const normalized = structuredClone(current);
		const request =
			normalized.components.schemas.RuntimeSkillResourceReadRequestV1;
		const response =
			normalized.components.schemas.RuntimeSkillResourceReadResponseV1;
		delete request.properties?.generationId;
		request.required = request.required?.filter(
			(key) => key !== "generationId",
		);
		delete response.properties?.generationId;
		response.required = response.required?.filter(
			(key) => key !== "generationId",
		);
		return sameValue(previous, normalized);
	}
	if (
		previous.paths?.[paths[0]] !== undefined ||
		previous.paths?.[paths[1]] !== undefined ||
		schemas.some((name) => previous.components?.schemas?.[name] !== undefined)
	)
		return false;
	const previousCommands = previous.components?.schemas?.[commandSchema]?.enum;
	const currentCommands = current.components?.schemas?.[commandSchema]?.enum;
	if (
		!Array.isArray(previousCommands) ||
		!Array.isArray(currentCommands) ||
		currentCommands.length !== previousCommands.length + 1 ||
		!currentCommands.includes(command) ||
		currentCommands.filter((value) => value !== command).join("\n") !==
			previousCommands.join("\n")
	)
		return false;
	const addition = {
		command,
		paths: Object.fromEntries(
			paths.map((path) => [path, current.paths?.[path]]),
		),
		schemas: Object.fromEntries(
			schemas.map((name) => [name, current.components?.schemas?.[name]]),
		),
	};
	const fingerprint = createHash("sha256")
		.update(JSON.stringify(addition))
		.digest("hex");
	if (
		fingerprint !==
		"de287f89e1061b77f7ff91bcba16ce559d8748a97f261095eca9f82f8f069aac"
	)
		return false;
	const normalized = structuredClone(current);
	normalized.components.schemas[commandSchema].enum = previousCommands;
	for (const path of paths) delete normalized.paths[path];
	for (const name of schemas) delete normalized.components.schemas[name];
	return sameValue(previous, normalized);
}

function isRuntimeSkillReadGrantCommandOpenApiAddition(previous, current) {
	const previousCommands =
		previous.components?.schemas?.ExecutionGrantCommandV1?.enum;
	const currentCommands =
		current.components?.schemas?.ExecutionGrantCommandV1?.enum;
	if (
		!Array.isArray(previousCommands) ||
		!Array.isArray(currentCommands) ||
		currentCommands.length !== previousCommands.length + 1 ||
		!currentCommands.includes("skills.read") ||
		currentCommands.filter((value) => value !== "skills.read").join("\n") !==
			previousCommands.join("\n")
	)
		return false;
	const normalized = structuredClone(current);
	normalized.components.schemas.ExecutionGrantCommandV1.enum = previousCommands;
	return sameValue(previous, normalized);
}

// #5290 permits removal of exactly the retired Core Native endpoint and scheme.
function isRetiredCoreEndpointRemoval(previous, current) {
	const path = "/internal/runtime/v1/core-pod-admission";
	const scheme = "CorePodChallengeBearer";
	const operation = previous.paths?.[path];
	if (
		current.info?.title !== "Agent Infra Workload Readiness Contract" ||
		current.paths?.[path] !== undefined ||
		current.components?.securitySchemes?.[scheme] !== undefined ||
		operation === undefined ||
		createHash("sha256").update(JSON.stringify(operation)).digest("hex") !==
			"1cf27d60696ceb7b7a5a70ba4f33cde025dc31bc11ab030c379d035bb63a98f4" ||
		!sameValue(previous.components?.securitySchemes?.[scheme], {
			scheme: "bearer",
			type: "http",
		})
	)
		return false;
	const normalized = structuredClone(previous);
	delete normalized.paths[path];
	delete normalized.components.securitySchemes[scheme];
	return sameValue(current, normalized);
}

// #4629 adds the same optional release scope to the readiness request, claims and response.
function isBrowserReleaseReadinessAddition(previous, current) {
	const normalized = structuredClone(current);
	for (const name of [
		"WorkloadReadinessRequestV1",
		"WorkloadReadinessGrantClaimsV1",
		"WorkloadReadinessResponseV1",
	]) {
		const properties = normalized.components?.schemas?.[name]?.properties;
		if (
			!properties?.browserRelease ||
			previous.components?.schemas?.[name]?.properties?.browserRelease !==
				undefined
		)
			return false;
		const digest = createHash("sha256")
			.update(JSON.stringify(properties.browserRelease))
			.digest("hex");
		if (
			digest !==
			"9e27dada3e9195b830fa74cdf520f1d5866ebb04decb88b68b8ba08731f316e2"
		)
			return false;
		delete properties.browserRelease;
	}
	return sameValue(previous, normalized);
}

// #1717 delivers the optional, signed Browser declaration/probe facts through
// the existing readiness and Runtime capability contracts. The fields are
// additive and remain optional when Browser is absent; no existing operation,
// response or required field changes.
function isRuntimeBrowserEvidenceOpenApiAddition(previous, current) {
	const normalized = structuredClone(current);
	let changed = false;
	const host = normalized.components?.schemas?.RuntimeCapabilitiesV1;
	const previousHost = previous.components?.schemas?.RuntimeCapabilitiesV1;
	if (
		host?.properties?.browser !== undefined &&
		previousHost?.properties?.browser === undefined &&
		normalized.components?.schemas?.RuntimeBrowserCapabilityProbeEvidenceV1
	) {
		delete host.properties.browser;
		delete normalized.components.schemas
			.RuntimeBrowserCapabilityProbeEvidenceV1;
		delete normalized.components.schemas.BrowserCapabilityBindingV1;
		changed = true;
	}
	for (const name of [
		"RuntimeBrowserCapabilityProbeEvidenceV1",
		"BrowserCapabilityBindingV1",
	]) {
		if (
			normalized.components?.schemas?.[name] !== undefined &&
			previous.components?.schemas?.[name] === undefined
		) {
			delete normalized.components.schemas[name];
			changed = true;
		}
	}
	const readinessNames = [
		"WorkloadReadinessGrantClaimsV1",
		"WorkloadReadinessRequestV1",
		"WorkloadReadinessResponseV1",
	];
	if (
		readinessNames.every(
			(name) => normalized.components?.schemas?.[name] !== undefined,
		)
	) {
		for (const name of readinessNames) {
			const schema = normalized.components.schemas[name];
			if (schema.properties?.browserDeclaration !== undefined) {
				if (
					previous.components?.schemas?.[name]?.properties
						?.browserDeclaration !== undefined
				)
					return false;
				delete schema.properties.browserDeclaration;
				changed = true;
			}
			if (schema.properties?.browserBinding !== undefined) {
				if (
					previous.components?.schemas?.[name]?.properties?.browserBinding !==
					undefined
				)
					return false;
				delete schema.properties.browserBinding;
				changed = true;
			}
		}
		const response = normalized.components.schemas.WorkloadReadinessResponseV1;
		const previousResponse =
			previous.components?.schemas?.WorkloadReadinessResponseV1;
		if (
			response.properties?.capabilities?.properties?.browser !== undefined &&
			previousResponse?.properties?.capabilities?.properties?.browser ===
				undefined
		) {
			delete response.properties.capabilities.properties.browser;
			changed = true;
		}
	}
	return changed && sameValue(previous, normalized);
}

// #1541 corrects only the approved opaque S3 VersionId inside fixed Skill package references.
// Normalize this exact difference before the ordinary comparison; no other field is exempt.
function normalizeSkillPackageObjectVersions(previous, current, changes) {
	const oldVersion = {
		pattern: "^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$",
		type: "string",
	};
	const newVersion = {
		maxLength: 1024,
		minLength: 1,
		pattern: "^(?!null(?![\\s\\S]))[\\s\\S]+$",
		type: "string",
	};
	const normalized = structuredClone(current);
	const visit = (oldValue, newValue) => {
		if (
			!oldValue ||
			!newValue ||
			typeof oldValue !== "object" ||
			typeof newValue !== "object"
		)
			return;
		const oldProperties = oldValue.properties;
		const newProperties = newValue.properties;
		if (
			[
				"skillId",
				"skillVersionId",
				"packageDigest",
				"manifestDigest",
				"signatureDigest",
			].every((field) => oldProperties?.[field] && newProperties?.[field]) &&
			sameValue(oldProperties.packageObjectVersion, oldVersion) &&
			!sameValue(
				oldProperties.packageObjectVersion,
				newProperties.packageObjectVersion,
			)
		) {
			if (sameValue(newProperties.packageObjectVersion, newVersion))
				newProperties.packageObjectVersion = structuredClone(
					oldProperties.packageObjectVersion,
				);
			else
				changes.push(
					"changed fixed Skill packageObjectVersion outside approved correction",
				);
		}
		for (const [key, value] of Object.entries(oldValue))
			if (newValue[key] !== undefined) visit(value, newValue[key]);
	};
	for (const name of [
		"AgentWorkloadDesiredV1",
		"KubernetesReconcileResultV1",
		"WorkerWorkloadExpectedRevisionV1",
		"WorkerWorkloadResultV1",
	])
		visit(previous.$defs?.[name], normalized.$defs?.[name]);
	return normalized;
}

// #1608 adds only these two audited Platform confirmation actions and the pinned
// employee installation paths. Unchanged actions may be removed from both sides
// when comparing historical exceptions whose hashes predate this addition.
const installationAuditActions = [
	"connection.installation.begin",
	"connection.installation.confirm",
];
function isConnectionInstallationOpenApiAddition(previous, current) {
	const normalized = structuredClone(current);
	const before =
		previous.components?.schemas?.ScopedPlatformAuditActionV1?.enum;
	const after = current.components?.schemas?.ScopedPlatformAuditActionV1?.enum;
	let changed = false;
	if (
		Array.isArray(before) &&
		Array.isArray(after) &&
		installationAuditActions.every(
			(action) => !before.includes(action) && after.includes(action),
		)
	) {
		const expected = before.flatMap((action) =>
			action === "skill.version.refused"
				? [action, ...installationAuditActions]
				: [action],
		);
		if (!sameValue(after, expected)) return false;
		normalized.components.schemas.ScopedPlatformAuditActionV1.enum =
			structuredClone(before);
		changed = true;
	}
	const paths = [
		"/api/connection-installations",
		"/api/connection-installations/{authorizationId}",
		"/api/connection-installations/{authorizationId}/confirm",
	];
	const added = paths.filter(
		(path) =>
			previous.paths?.[path] === undefined &&
			current.paths?.[path] !== undefined,
	);
	if (added.length !== 0 && added.length !== 3) return false;
	if (added.length === 3) {
		const value = Object.fromEntries(
			paths.map((path) => [path, current.paths[path]]),
		);
		if (
			createHash("sha256").update(JSON.stringify(value)).digest("hex") !==
			"a2072cebeabe24c44b0d062db60f6caa86874f5bd9ef65df382169e41346a75f"
		)
			return false;
		for (const path of paths) delete normalized.paths[path];
		changed = true;
	}
	return changed && findBreakingChanges(previous, normalized).length === 0;
}

// #5092 adds two administrator operations to the existing installation contract.
function isConnectionHistoricalRevocationAdministrationOpenApiAddition(
	previous,
	current,
) {
	const paths = [
		"/internal/platform/v1/connection-manual-installations/{authorizationId}/revocation-selector",
		"/internal/platform/v1/connection-historical-revocation/distrust",
	];
	if (
		paths.some(
			(path) =>
				previous.paths?.[path] !== undefined ||
				current.paths?.[path] === undefined,
		)
	)
		return false;
	const operations = Object.fromEntries(
		paths.map((path) => [path, current.paths[path]]),
	);
	if (
		createHash("sha256").update(JSON.stringify(operations)).digest("hex") !==
		"9815c0526d1e0ab11b8d3b9ca0c8d7b360dedce16cfa9fc922e48401d64aa273"
	)
		return false;
	const normalized = structuredClone(current);
	for (const path of paths) delete normalized.paths[path];
	return sameValue(previous, normalized);
}

// #1756 adds the administrator employee disable/reenable operation, its
// status/result schemas, and the two bounded user governance audit actions.
function isPlatformUserDisableOpenApiAddition(previous, current) {
	const path = "/api/v2/admin/users/{userId}/disable";
	const schemas = [
		"PlatformUserDisableCommandV1",
		"PlatformUserDisableStatusV1",
		"PlatformUserDisableResultV1",
	];
	const actions = ["platform.user.disabled", "platform.user.reenabled"];
	const oldActions =
		previous.components?.schemas?.ScopedPlatformAuditActionV1?.enum;
	const newActions =
		current.components?.schemas?.ScopedPlatformAuditActionV1?.enum;
	const subjectTypeNames = [
		"PlatformAuditProjectionV1",
		"PlatformAuditProjectionV2",
	];
	const hasGovernance = (document) =>
		document.paths?.[path] !== undefined ||
		schemas.some(
			(schema) => document.components?.schemas?.[schema] !== undefined,
		) ||
		actions.some((action) =>
			document.components?.schemas?.ScopedPlatformAuditActionV1?.enum?.includes(
				action,
			),
		) ||
		subjectTypeNames.some((name) =>
			document.components?.schemas?.[
				name
			]?.properties?.subjectType?.enum?.includes("user"),
		);
	const removeGovernance = (document) => {
		if (document.paths?.[path] !== undefined) delete document.paths[path];
		for (const schema of schemas) {
			if (document.components?.schemas?.[schema] !== undefined)
				delete document.components.schemas[schema];
		}
		const auditActions =
			document.components?.schemas?.ScopedPlatformAuditActionV1?.enum;
		if (Array.isArray(auditActions))
			document.components.schemas.ScopedPlatformAuditActionV1.enum =
				auditActions.filter((action) => !actions.includes(action));
		for (const name of subjectTypeNames) {
			const subjectType =
				document.components?.schemas?.[name]?.properties?.subjectType?.enum;
			if (Array.isArray(subjectType))
				document.components.schemas[name].properties.subjectType.enum =
					subjectType.filter((kind) => kind !== "user");
		}
		return document;
	};
	if (hasGovernance(previous)) {
		if (!hasGovernance(current)) return false;
		for (const schema of schemas) {
			if (
				previous.components?.schemas?.[schema] !== undefined &&
				!sameValue(
					previous.components.schemas[schema],
					current.components?.schemas?.[schema],
				)
			)
				return false;
		}
		if (
			previous.paths?.[path] !== undefined &&
			!sameValue(previous.paths[path], current.paths?.[path])
		)
			return false;
		const previousGovernanceActions =
			previous.components?.schemas?.ScopedPlatformAuditActionV1?.enum?.filter(
				(action) => actions.includes(action),
			);
		const currentGovernanceActions =
			current.components?.schemas?.ScopedPlatformAuditActionV1?.enum?.filter(
				(action) => actions.includes(action),
			);
		if (!sameValue(previousGovernanceActions, currentGovernanceActions))
			return false;
		for (const name of subjectTypeNames) {
			const previousGovernanceSubjects = previous.components?.schemas?.[
				name
			]?.properties?.subjectType?.enum?.filter((kind) => kind === "user");
			const currentGovernanceSubjects = current.components?.schemas?.[
				name
			]?.properties?.subjectType?.enum?.filter((kind) => kind === "user");
			if (!sameValue(previousGovernanceSubjects, currentGovernanceSubjects))
				return false;
		}
		return (
			findBreakingChanges(
				removeGovernance(structuredClone(previous)),
				removeGovernance(structuredClone(current)),
			).length === 0
		);
	}
	const pathValue = current.paths?.[path];
	const currentSchemas = schemas.filter(
		(schema) => current.components?.schemas?.[schema] !== undefined,
	);
	const hasPrimaryAddition =
		pathValue !== undefined || currentSchemas.length > 0;
	if (
		hasPrimaryAddition &&
		(pathValue === undefined || currentSchemas.length !== schemas.length)
	)
		return false;
	if (Array.isArray(oldActions) || Array.isArray(newActions)) {
		if (
			!Array.isArray(oldActions) ||
			!Array.isArray(newActions) ||
			newActions.filter((action) => actions.includes(action)).length !==
				actions.length ||
			!sameValue(
				newActions.filter((action) => !actions.includes(action)),
				oldActions,
			)
		)
			return false;
	}
	const subjectTypes = {};
	for (const name of subjectTypeNames) {
		const before =
			previous.components?.schemas?.[name]?.properties?.subjectType?.enum;
		const after =
			current.components?.schemas?.[name]?.properties?.subjectType?.enum;
		if (after === undefined) continue;
		if (
			!Array.isArray(before) ||
			!Array.isArray(after) ||
			before.includes("user") ||
			after.filter((kind) => kind === "user").length !== 1 ||
			!sameValue(
				after.filter((kind) => kind !== "user"),
				before,
			)
		)
			return false;
		subjectTypes[name] = after;
	}
	const addition = {
		path,
		pathValue,
		schemas: Object.fromEntries(
			currentSchemas.map((schema) => [
				schema,
				current.components.schemas[schema],
			]),
		),
		auditActions: actions,
		subjectTypes,
	};
	const additionHash = createHash("sha256")
		.update(JSON.stringify(addition))
		.digest("hex");
	if (
		![
			"7d6b294b1fceccc25951e3a151230a1a814107d894e374074d64e6f7171b4d2a",
			"b59e8320af07f35f0d8a5c59577f1ce00dbcb77ba2f89fead71e95e4fa249e8b",
		].includes(additionHash)
	)
		return false;
	const normalized = removeGovernance(structuredClone(current));
	return findBreakingChanges(previous, normalized).length === 0;
}
function isConnectionInstallationAuthorizationUrlAddition(previous, current) {
	const normalized = structuredClone(current);
	const paths = [
		["/api/connection-installations", "post", "202"],
		["/api/connection-installations/{authorizationId}", "post", "200"],
		["/api/connection-installations/{authorizationId}/confirm", "post", "202"],
	];
	let changed = false;
	for (const [path, method, status] of paths) {
		const before =
			previous.paths?.[path]?.[method]?.responses?.[status]?.content?.[
				"application/json"
			]?.schema?.properties?.authorizationUrl;
		const after =
			normalized.paths?.[path]?.[method]?.responses?.[status]?.content?.[
				"application/json"
			]?.schema?.properties?.authorizationUrl;
		if (before !== undefined || after === undefined) return false;
		delete normalized.paths[path][method].responses[status].content[
			"application/json"
		].schema.properties.authorizationUrl;
		changed = true;
	}
	return changed && findBreakingChanges(previous, normalized).length === 0;
}

// #1760 and #2305 add optional verified runtime capabilities to Agent API
// projections. Browser/native-metadata-absent consumers keep the historical
// response shape.
function isPilotBrowserProjectionOpenApiAddition(previous, current) {
	const normalized = structuredClone(current);
	let changed = false;
	for (const name of ["AgentProjectionV1", "AgentProjectionV2"]) {
		const currentCapabilities =
			normalized.components?.schemas?.[name]?.properties?.capabilities;
		const previousCapabilities =
			previous.components?.schemas?.[name]?.properties?.capabilities;
		if (
			currentCapabilities?.properties?.browser !== undefined &&
			previousCapabilities?.properties?.browser === undefined
		) {
			delete currentCapabilities.properties.browser;
			changed = true;
		}
		if (
			currentCapabilities?.properties?.nativeMetadata !== undefined &&
			previousCapabilities?.properties?.nativeMetadata === undefined
		) {
			delete currentCapabilities.properties.nativeMetadata;
			changed = true;
		}
	}
	return changed && findBreakingChanges(previous, normalized).length === 0;
}

// #2861 adds only the reviewed optional timestamp and directory user projection.
// Preserve every pre-existing field and reject broader identity or required fields.
const applicationApplicantProjection = {
	anyOf: [
		{
			additionalProperties: false,
			properties: {
				displayName: { minLength: 1, type: "string" },
				roles: {
					items: { enum: ["employee", "system_admin"], type: "string" },
					minItems: 1,
					type: "array",
				},
				userId: { minLength: 1, type: "string" },
			},
			required: ["userId", "displayName", "roles"],
			type: "object",
		},
		{ type: "null" },
	],
};

function stripApplicationProjectionLifecycleFields(previousSchemas, schemas) {
	let changed = false;
	for (const name of [
		"AgentApplicationProjectionV1",
		"AgentApplicationProjectionV2",
	]) {
		const before = previousSchemas[name]?.properties ?? {};
		const schema = schemas[name];
		const after = schema?.properties;
		if (!after) continue;
		const expected = {
			updatedAt: before.submittedAt ?? after.submittedAt,
			applicant: applicationApplicantProjection,
		};
		for (const [field, expectedSchema] of Object.entries(expected)) {
			if (
				before[field] === undefined &&
				after[field] !== undefined &&
				!schema.required?.includes(field) &&
				sameValue(after[field], expectedSchema)
			) {
				delete after[field];
				changed = true;
			}
		}
	}
	return changed;
}

function isApplicationProjectionLifecycleFieldsOpenApiAddition(
	previous,
	current,
) {
	const normalized = structuredClone(current);
	const changed = stripApplicationProjectionLifecycleFields(
		previous.components?.schemas ?? {},
		normalized.components?.schemas ?? {},
	);
	return changed && findBreakingChanges(previous, normalized).length === 0;
}

// Runtime operation facts may add optional, non-secret Connection consumer
// references without invalidating existing event readers.
function normalizeRuntimeConnectionAssociationOpenApiAddition(current) {
	const normalized = structuredClone(current);
	const fields = ["consumerId", "instanceRef", "credentialRevision"];
	const visit = (value) => {
		if (Array.isArray(value)) {
			for (const item of value) visit(item);
			return;
		}
		if (value === null || typeof value !== "object") return;
		if (
			value.properties &&
			typeof value.properties === "object" &&
			value.properties.serviceRef &&
			value.properties.verification
		) {
			for (const field of fields) {
				const schema = value.properties[field];
				if (schema === undefined || value.required?.includes(field)) continue;
				if (
					schema === null ||
					typeof schema !== "object" ||
					Array.isArray(schema) ||
					schema.type !== "string" ||
					schema.pattern !== "^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$" ||
					Object.keys(schema).some((key) => key !== "type" && key !== "pattern")
				)
					continue;
				delete value.properties[field];
			}
		}
		for (const child of Object.values(value)) visit(child);
	};
	visit(normalized);
	return normalized;
}

// #2528 adds the authenticated Browser command route. It is additive and
// leaves all existing request/response schemas unchanged.
function isBrowserCommandOpenApiAddition(previous, current) {
	const path = "/api/v1/conversations/{conversationId}/browser/commands";
	if (
		previous.paths?.[path] !== undefined ||
		current.paths?.[path] === undefined
	)
		return false;
	const normalized = structuredClone(current);
	delete normalized.paths[path];
	for (const name of [
		"BrowserCommandAcceptedProjectionV1",
		"BrowserCommandRequestV1",
	])
		delete normalized.components?.schemas?.[name];
	return findBreakingChanges(previous, normalized).length === 0;
}

// #2181 binds mounted Skill resources to the directory generation. Treat the
// additive generation field as a reviewed compatibility extension for the
// already published Runtime V1 host read contract.
function normalizeRuntimeSkillHostReadJsonSchemaAddition(previous, current) {
	const normalized = structuredClone(current);
	const previousSchemas = previous.$defs ?? previous.components?.schemas;
	const names = [
		"RuntimeSkillResourceReadRequestV1",
		"RuntimeSkillResourceReadResponseV1",
	];
	if (
		names.some(
			(name) => previousSchemas?.[name]?.properties?.generationId !== undefined,
		)
	)
		return normalized;
	const schemas = normalized.$defs ?? normalized.components?.schemas;
	for (const name of names) {
		const schema = schemas?.[name];
		if (!schema) continue;
		delete schema.properties?.generationId;
		if (Array.isArray(schema.required))
			schema.required = schema.required.filter((key) => key !== "generationId");
	}
	return normalized;
}

function normalizeApplicationProjectionLifecycleFieldsJsonSchemaAddition(
	previous,
	current,
) {
	const normalized = structuredClone(current);
	stripApplicationProjectionLifecycleFields(
		previous.$defs ?? previous.components?.schemas ?? {},
		normalized.$defs ?? normalized.components?.schemas ?? {},
	);
	return normalized;
}

// #2390 adds the self-managed multi-service Agent source as an additive branch
// to the existing Agent source unions. Remove that reviewed branch before the
// historical OpenAPI comparison so older single-image consumers remain valid.
function stripMultiServiceSourceOpenApiBranches(value) {
	const normalized = structuredClone(value);
	const isMultiServiceBranch = (value) =>
		value &&
		typeof value === "object" &&
		value.properties?.kind?.const === "custom" &&
		value.properties?.interactionMode?.const === "self-managed" &&
		value.properties?.identityResponsibility?.const === "self-managed" &&
		value.properties?.manifest !== undefined;
	const visit = (value) => {
		if (!value || typeof value !== "object") return value;
		if (Array.isArray(value)) return value.map(visit);
		for (const [key, child] of Object.entries(value)) {
			if ((key === "anyOf" || key === "oneOf") && Array.isArray(child)) {
				const filtered = child.filter((branch) => {
					if (!isMultiServiceBranch(branch)) return true;
					return false;
				});
				value[key] = filtered.map(visit);
			} else value[key] = visit(child);
		}
		return value;
	};
	visit(normalized);
	return normalized;
}

// #2396 在公共终止错误码末尾追加 MULTI_SERVICE_RESOURCE_CAP_EXCEEDED。只有基线完全
// 没有该错误码时才从当前契约中剔除这一追加项；基线已有时照常比较，删除仍会被检测到。
const multiServiceResourceCapErrorCode = "MULTI_SERVICE_RESOURCE_CAP_EXCEEDED";
function normalizeMultiServiceResourceCapErrorCodeAddition(previous, current) {
	if (JSON.stringify(previous).includes(multiServiceResourceCapErrorCode))
		return current;
	const normalized = structuredClone(current);
	const visit = (value) => {
		if (!value || typeof value !== "object") return;
		if (Array.isArray(value)) {
			for (const child of value) visit(child);
			return;
		}
		// #3375 之后 QUEUE_FULL 可以紧跟在它后面。
		const at = Array.isArray(value.enum)
			? value.enum.indexOf(multiServiceResourceCapErrorCode)
			: -1;
		if (
			at > 0 &&
			value.enum[at - 1] === "ORIGINAL_RESPONSE_ALREADY_FINISHED" &&
			(at === value.enum.length - 1 ||
				(at === value.enum.length - 2 && value.enum.at(-1) === "QUEUE_FULL"))
		)
			value.enum = value.enum.filter((_, index) => index !== at);
		for (const child of Object.values(value)) visit(child);
	};
	visit(normalized);
	return normalized;
}

// #3375 在公共终止错误码末尾追加 QUEUE_FULL（补充指令转入排队时排队已满）。只有基线完全
// 没有该值、且它紧跟在 MULTI_SERVICE_RESOURCE_CAP_EXCEEDED 之后时才去掉，其余改动照常比较。
const queueFullErrorCode = "QUEUE_FULL";
function normalizeQueueFullErrorCodeAddition(previous, current) {
	if (JSON.stringify(previous).includes(`"${queueFullErrorCode}"`))
		return current;
	if (!JSON.stringify(current).includes(`"${queueFullErrorCode}"`))
		return current;
	const normalized = structuredClone(current);
	const visit = (value) => {
		if (!value || typeof value !== "object") return;
		if (Array.isArray(value)) {
			for (const child of value) visit(child);
			return;
		}
		if (
			Array.isArray(value.enum) &&
			value.enum.at(-1) === queueFullErrorCode &&
			value.enum.at(-2) === multiServiceResourceCapErrorCode
		)
			value.enum = value.enum.slice(0, -1);
		for (const child of Object.values(value)) visit(child);
	};
	visit(normalized);
	return normalized;
}

// #3873 appends one retryable upload error; all existing codes and fields stay exact.
function normalizeUploadRateLimitErrorCodeAddition(previous, current) {
	const code = '"UPLOAD_RATE_LIMITED"';
	if (
		JSON.stringify(previous).includes(code) ||
		!JSON.stringify(current).includes(code)
	)
		return current;
	const normalized = structuredClone(current);
	const codes = [
		"AGENT_BUSY",
		"AGENT_STARTING",
		"AGENT_UPDATING",
		"RUNTIME_UNAVAILABLE",
		"CONNECTION_UNAVAILABLE",
		"PROVIDER_RATE_LIMITED",
		"DEPENDENCY_UNAVAILABLE",
		"INTERNAL_ERROR",
		"UPLOAD_RATE_LIMITED",
	];
	const visit = (value) => {
		if (!value || typeof value !== "object") return;
		if (
			sameValue(value.properties?.code?.enum, codes) &&
			value.properties?.retryable?.const === true
		)
			value.properties.code.enum = codes.slice(0, -1);
		for (const child of Object.values(value)) visit(child);
	};
	visit(normalized);
	return normalized;
}

// #3639: allow only the pinned experiment/scoring surface and explicit credential ceilings.
function normalizeEvaluationExperiments3639(document) {
	if (
		!document.openapi ||
		(!JSON.stringify(document).includes('"eval:run"') &&
			!JSON.stringify(document).includes('"evaluation.experiment.create"') &&
			!document.paths?.["/api/v2/evaluation/experiments"])
	)
		return document;
	const normalized = structuredClone(document);
	const paths = [
		"/api/v2/evaluation/experiments",
		"/api/v2/evaluation/experiments/{experimentId}",
		"/api/v2/evaluation/experiments/{experimentId}/cancel",
		"/api/v2/evaluation/scores/{scoreId}",
		"/api/v2/evaluation/scores/{scoreId}/content",
		"/api/v2/evaluation/scores/{scoreId}/human",
		"/api/v2/evaluation/scores/{scoreId}/review-context",
		"/api/v2/evaluation/scores/{scoreId}/reviews",
	];
	const schemas = [
		"EvaluationExperimentCreateV1",
		"EvaluationExperimentPageV1",
		"EvaluationExperimentV1",
		"EvaluationReviewPageV1",
		"EvaluationReviewV1",
		"EvaluationScoreMetadataV1",
		"EvaluationScoreSubmitV1",
		"EvaluationScoringContextV1",
	];
	const values = Object.fromEntries(
		schemas.map((name) => [name, document.components?.schemas?.[name]]),
	);
	const found = paths.filter((path) => document.paths?.[path] !== undefined);
	const digest = (value) =>
		createHash("sha256").update(JSON.stringify(value)).digest("hex");
	if (
		found.length === paths.length &&
		digest({
			paths: Object.fromEntries(
				paths.map((path) => [path, document.paths[path]]),
			),
			schemas: values,
		}) === "47797d583a9278b24e0e9c673b90ff9a2679f83fe58eb09cbc9babcd1c3f4a9f"
	) {
		for (const path of paths) delete normalized.paths[path];
		for (const name of schemas) delete normalized.components.schemas[name];
	} else if (
		found.length === 0 &&
		digest(values) ===
			"4a5a5fc404cd05e52ccc841d3f1d882520f63332b247e13400dc7dffa7010435"
	)
		for (const name of schemas) delete normalized.components.schemas[name];
	const scopes = [
		"agent:create",
		"agent:manage",
		"agent:use",
		"agent:read",
		"eval:data",
	];
	const visit = (value) => {
		if (!value || typeof value !== "object") return;
		const scope = value.properties?.scopes;
		if (
			scope?.maxItems === 8 &&
			sameValue(scope.items?.enum, [
				...scopes,
				"eval:run",
				"eval:score",
				"eval:review",
			])
		) {
			scope.maxItems = 5;
			scope.items.enum = scopes;
		}
		for (const child of Object.values(value)) visit(child);
	};
	visit(normalized);
	const actions = [
		"evaluation.experiment.create",
		"evaluation.experiment.cancel",
		"evaluation.derived.confirm",
		"evaluation.score.completed",
		"evaluation.score.human",
		"evaluation.score.reviewed",
	];
	const actionSchema =
		normalized.components?.schemas?.ScopedPlatformAuditActionV1;
	if (
		actionSchema &&
		actions.every(
			(action) =>
				actionSchema.enum?.filter((value) => value === action).length === 1,
		) &&
		sameValue(
			actionSchema.enum.slice(
				actionSchema.enum.indexOf(actions[0]),
				actionSchema.enum.indexOf(actions[0]) + actions.length,
			),
			actions,
		)
	)
		actionSchema.enum = actionSchema.enum.filter(
			(action) => !actions.includes(action),
		);
	for (const name of [
		"ScopedPlatformAuditProjectionV1",
		"ScopedPlatformAuditProjectionV2",
	]) {
		const subject =
			normalized.components?.schemas?.[name]?.properties?.subject?.properties
				?.kind;
		const added = [
			"evaluation_experiment",
			"evaluation_object",
			"evaluation_score",
		];
		if (
			added.every(
				(value) => subject?.enum?.filter((kind) => kind === value).length === 1,
			)
		)
			subject.enum = subject.enum.filter((kind) => !added.includes(kind));
	}
	return isDeepStrictEqual(normalized, document) ? document : normalized;
}

// #3638: exact dataset surface plus the explicit Eval credential/audit additions.
// Existing paths, actor kinds, security and unrelated schemas still compare normally.
function normalizeEvaluationData3638(document) {
	if (!document.openapi) return document;
	// Other extension normalizers recurse on already stripped documents. Most of
	// those states have no Eval material: avoid cloning/hashing the whole OpenAPI.
	const serialized = JSON.stringify(document);
	if (
		!serialized.includes('"eval:data"') &&
		!serialized.includes('"evaluation.') &&
		!Object.keys(document.components?.schemas ?? {}).some((name) =>
			name.startsWith("Evaluation"),
		) &&
		!Object.keys(document.paths ?? {}).some((path) =>
			path.startsWith("/api/v2/evaluation/"),
		)
	) {
		return document;
	}
	const normalized = structuredClone(document);
	const paths = [
		"/api/v2/evaluation/datasets",
		"/api/v2/evaluation/datasets/{datasetId}/grants",
		"/api/v2/evaluation/datasets/{datasetId}/grants/{grantId}",
		"/api/v2/evaluation/datasets/{datasetId}/versions",
		"/api/v2/evaluation/datasets/{datasetId}/versions/{versionId}/confirm",
		"/api/v2/evaluation/datasets/{datasetId}/versions/{versionId}/content",
	];
	const schemas = [
		"EvaluationDatasetContentV1",
		"EvaluationDatasetCreateV1",
		"EvaluationDatasetPageV1",
		"EvaluationDatasetV1",
		"EvaluationGrantCreateV1",
		"EvaluationGrantV1",
		"EvaluationRevisionCommandV1",
		"EvaluationVersionReserveV1",
		"EvaluationVersionV1",
	];

	const foundPaths = paths.filter(
		(path) => document.paths?.[path] !== undefined,
	);
	const foundSchemas = Object.fromEntries(
		schemas.map((name) => [name, document.components?.schemas?.[name]]),
	);
	const schemaDigest = createHash("sha256")
		.update(JSON.stringify(foundSchemas))
		.digest("hex");
	if (foundPaths.length === paths.length) {
		const addition = {
			paths: Object.fromEntries(
				paths.map((path) => [path, document.paths[path]]),
			),
			schemas: foundSchemas,
		};
		if (
			createHash("sha256").update(JSON.stringify(addition)).digest("hex") ===
			"7e7241467db23ed386b6d907f2ae1fc522d0df84408a3ed0f6d3173cb10673ff"
		) {
			for (const path of paths) delete normalized.paths[path];
			for (const name of schemas) delete normalized.components.schemas[name];
		}
	} else if (
		foundPaths.length === 0 &&
		schemaDigest ===
			"f8cae0088360d6dc4451efe9e4ef88197477a2592fba891ef6cd69d7ca79aea6"
	) {
		// Historical path-addition fixtures may retain unused, identical new schemas.
		for (const name of schemas) delete normalized.components.schemas[name];
	}
	const scopes = ["agent:create", "agent:manage", "agent:use", "agent:read"];
	const visit = (value) => {
		if (!value || typeof value !== "object") return;
		const scope = value.properties?.scopes;
		if (
			scope?.maxItems === 5 &&
			sameValue(scope.items?.enum, [...scopes, "eval:data"])
		) {
			scope.maxItems = 4;
			scope.items.enum = scopes;
		}
		for (const child of Object.values(value)) visit(child);
	};
	visit(normalized);
	const actions = [
		"evaluation.dataset.list",
		"evaluation.dataset.create",
		"evaluation.version.reserve",
		"evaluation.grant.create",
		"evaluation.grant.revoke",
		"evaluation.content.write",
		"evaluation.content.confirm",
		"evaluation.content.read",
		"evaluation.content.delete",
	];
	const currentActions =
		normalized.components?.schemas?.ScopedPlatformAuditActionV1?.enum;
	if (
		Array.isArray(currentActions) &&
		sameValue(
			currentActions.slice(
				currentActions.indexOf(actions[0]),
				currentActions.indexOf(actions[0]) + actions.length,
			),
			actions,
		) &&
		actions.every(
			(action) =>
				currentActions.filter((value) => value === action).length === 1,
		)
	) {
		normalized.components.schemas.ScopedPlatformAuditActionV1.enum =
			currentActions.filter((action) => !actions.includes(action));
		for (const name of [
			"ScopedPlatformAuditProjectionV1",
			"ScopedPlatformAuditProjectionV2",
		]) {
			const subject =
				normalized.components.schemas[name]?.properties?.subject?.properties
					?.kind;
			if (
				Array.isArray(subject?.enum) &&
				subject.enum.filter((kind) => kind === "evaluation_dataset").length ===
					1
			)
				subject.enum = subject.enum.filter(
					(kind) => kind !== "evaluation_dataset",
				);
		}
	}
	const result = isDeepStrictEqual(document, normalized)
		? document
		: normalized;
	return result;
}

let comparisonCache;

// #4455: only the optional v2 recovery-capability metadata; all old routes/auth/fields stay exact.
function normalizeConnectionResponseCredentialRecoveryMetadata(
	previous,
	current,
) {
	const path = "/api/v2/agents/{agentId}/connection-association";
	for (const method of ["get", "put", "delete"]) {
		const before =
			previous.paths?.[path]?.[method]?.responses?.["200"]?.content?.[
				"application/json"
			]?.schema;
		const after =
			current.paths?.[path]?.[method]?.responses?.["200"]?.content?.[
				"application/json"
			]?.schema;
		if (
			!after ||
			before?.properties?.credentialRecoveryAvailable !== undefined ||
			!sameValue(after.properties?.credentialRecoveryAvailable, {
				const: true,
				type: "boolean",
			}) ||
			after.required?.includes("credentialRecoveryAvailable")
		)
			return current;
	}
	const normalized = structuredClone(current);
	for (const method of ["get", "put", "delete"])
		delete normalized.paths[path][method].responses["200"].content[
			"application/json"
		].schema.properties.credentialRecoveryAvailable;
	return normalized;
}

function findBreakingChanges(previousValue, currentValue) {
	const isRoot = comparisonCache === undefined;
	comparisonCache ??= new Map();
	try {
		let key;
		try {
			// Keep property/array order and own undefined values in normalized states.
			key = serialize([previousValue, currentValue]).toString("base64");
		} catch {
			return evaluateBreakingChanges(previousValue, currentValue);
		}
		const cached = comparisonCache.get(key);
		if (cached !== undefined) return [...cached];
		const changes = evaluateBreakingChanges(previousValue, currentValue);
		comparisonCache.set(key, [...changes]);
		return changes;
	} finally {
		// Normalizer permutations share results only within this comparison.
		if (isRoot) {
			comparisonCache = undefined;
		}
	}
}

// #4983 also admits the private archive writer using the existing upload contract.
function normalizeWorkspaceArchiveWrite(previous, current) {
	const root =
		"/internal/v1/files/conversations/{conversationId}/checkpoints/{purpose}";
	const operations = [
		[root, "post"],
		[`${root}/parts/{part}`, "put"],
		[`${root}/confirm`, "post"],
	];
	const archiveHeader = "X-Platform-Archive-Pod-Uid";
	const parameters = (doc, path, method) =>
		doc.paths?.[path]?.[method]?.parameters ?? [];
	const named = (values, where, name) =>
		values.filter(
			(parameter) => parameter.in === where && parameter.name === name,
		);
	if (
		!operations.every(([path, method]) => {
			const before = parameters(previous, path, method);
			const after = parameters(current, path, method);
			const [purposeBefore] = named(before, "path", "purpose");
			const [purposeAfter] = named(after, "path", "purpose");
			const [operation] = named(
				before,
				"header",
				"X-Platform-Checkpoint-Operation",
			);
			return (
				isDeepStrictEqual(purposeBefore?.schema?.enum, [
					"round",
					"lifecycle",
				]) &&
				isDeepStrictEqual(purposeAfter?.schema?.enum, [
					"round",
					"lifecycle",
					"archive",
				]) &&
				named(before, "header", archiveHeader).length === 0 &&
				operation &&
				isDeepStrictEqual(named(after, "header", archiveHeader), [
					{ in: "header", name: archiveHeader, schema: operation.schema },
				])
			);
		})
	)
		return current;
	const normalized = structuredClone(current);
	for (const [path, method] of operations) {
		const values = parameters(normalized, path, method);
		named(values, "path", "purpose")[0].schema.enum.pop();
		normalized.paths[path][method].parameters = values.filter(
			(p) => p.name !== archiveHeader,
		);
	}
	return normalized;
}

// #4983: old Web clients still receive the strict list shape when they omit the header.
function normalizeWebWorkspaceRetention(previous, current) {
	const name = "x-platform-workspace-retention";
	const field = "workspaceRetentionStatus";
	const recentPath = "/api/v2/me/conversations/recent";
	const schema = (get) =>
		get?.responses?.["200"]?.content?.["application/json"]?.schema?.properties
			?.items;
	for (const path of ["/api/v1/agents/{agentId}/conversations", recentPath]) {
		const before = previous.paths?.[path]?.get;
		const after = current.paths?.[path]?.get;
		const list = schema(after);
		// Let the original #1052 fingerprint verify a first publication after
		// removing the two exact, opt-in retention additions.
		const firstRecentPublication =
			path === recentPath && previous.paths?.[path] === undefined;
		if (
			(!before && !firstRecentPublication) ||
			before?.parameters?.some((parameter) => parameter.name === name) ||
			schema(before)?.items?.properties?.[field] ||
			!isDeepStrictEqual(
				after?.parameters?.filter((parameter) => parameter.name === name),
				[{ in: "header", name, schema: { const: "1", type: "string" } }],
			) ||
			list?.items?.required?.includes(field) ||
			!isDeepStrictEqual(list?.items?.properties?.[field], {
				enum: ["archived", "restoring"],
				type: "string",
			})
		)
			continue;
		const normalized = structuredClone(current);
		const operation = normalized.paths[path].get;
		operation.parameters = operation.parameters.filter(
			(parameter) => parameter.name !== name,
		);
		const normalizedList = schema(operation);
		delete normalizedList.items.properties[field];
		if (
			path.startsWith("/api/v1/") &&
			isDeepStrictEqual(
				normalizedList.items,
				current.components?.schemas?.ConversationProjectionV1,
			)
		)
			normalizedList.items = {
				$ref: "#/components/schemas/ConversationProjectionV1",
			};
		return normalized;
	}
	return current;
}

function normalizeWebConversationTitle4980(previous, current) {
	const titlePath = "/api/v1/conversations/{conversationId}/title";
	const title = current.paths?.[titlePath];
	const removeTitle =
		previous.paths?.[titlePath] === undefined &&
		title !== undefined &&
		createHash("sha256").update(JSON.stringify(title)).digest("hex") ===
			"26bacff21a42759fc95713638ea7d75d137eed8a21b4f4fbb96b94030d40ade9";
	const readOnlyParameter = {
		in: "query",
		name: "includeReadOnly",
		schema: { type: "boolean" },
	};
	const isReadOnlyParameter = (parameter) =>
		parameter.in === "query" && parameter.name === "includeReadOnly";
	const listPaths = [
		"/api/v1/agents/{agentId}/conversations",
		"/api/v2/me/conversations/recent",
	].filter((path) => {
		const before = previous.paths?.[path]?.get?.parameters ?? [];
		const after = (current.paths?.[path]?.get?.parameters ?? []).filter(
			isReadOnlyParameter,
		);
		return (
			!before.some(isReadOnlyParameter) &&
			after.length === 1 &&
			isDeepStrictEqual(after[0], readOnlyParameter)
		);
	});
	const messageSchema = "MessageCommandRequestV1";
	const oldMessage = previous.components?.schemas?.[messageSchema];
	const message = current.components?.schemas?.[messageSchema];
	const removeAttachmentOnly =
		oldMessage !== undefined &&
		oldMessage.anyOf === undefined &&
		message !== undefined &&
		Object.keys(message).length === 1 &&
		message.anyOf?.length === 2 &&
		createHash("sha256")
			.update(JSON.stringify(message.anyOf[1]))
			.digest("hex") ===
			"bc8bca82a1dd6de3d2982ed6bd99d02cca7f93def3fa0647295144b20a4af321";
	const auditSchema = "ScopedPlatformAuditActionV1";
	const action = "conversation.title.renamed";
	const oldActions = previous.components?.schemas?.[auditSchema]?.enum;
	const actions = current.components?.schemas?.[auditSchema]?.enum;
	const hasApprovedAction = (values) => {
		if (!Array.isArray(values)) return false;
		const position = values.indexOf(action);
		return (
			position > 0 &&
			position === values.lastIndexOf(action) &&
			values[position - 1] === "conversation.model_selection.updated"
		);
	};
	// An unchanged rename action also has to compose with older guards that
	// fingerprint the exact audit enum. Check it on both sides before stripping.
	const removePreviousAuditAction =
		hasApprovedAction(oldActions) && hasApprovedAction(actions);
	const removeAuditAction =
		removePreviousAuditAction ||
		(Array.isArray(oldActions) &&
			!oldActions.includes(action) &&
			hasApprovedAction(actions));
	if (
		!removeTitle &&
		listPaths.length === 0 &&
		!removeAttachmentOnly &&
		!removeAuditAction
	)
		return { previous, current };
	const normalized = structuredClone(current);
	if (removeTitle) delete normalized.paths[titlePath];
	if (removeAuditAction)
		normalized.components.schemas[auditSchema].enum = actions.filter(
			(value) => value !== action,
		);
	const normalizedPrevious = removePreviousAuditAction
		? structuredClone(previous)
		: previous;
	if (removePreviousAuditAction)
		normalizedPrevious.components.schemas[auditSchema].enum = oldActions.filter(
			(value) => value !== action,
		);
	if (removeAttachmentOnly)
		normalized.components.schemas[messageSchema] = message.anyOf[0];
	for (const path of listPaths) {
		const get = normalized.paths[path].get;
		get.parameters = get.parameters.filter(
			(parameter) => !isReadOnlyParameter(parameter),
		);
	}
	return { previous: normalizedPrevious, current: normalized };
}

function normalizeExternalServiceOpenApiAdditions(previous, current) {
	const runtimePaths = {
		"/api/v2/me/external-runtime-targets":
			"9f4ba440eb052ef88d72642c80499a6ccc8048bd419444d6590c75f83c24d2f7",
		"/api/v2/agents/{agentId}/personal-runtime":
			"7c143030f77e9ac68cb22b814b6a76d3bd8f777e9b25af03ba1d6cca76ac9034",
	};
	for (const [path, digest] of Object.entries(runtimePaths)) {
		const operation = current.paths?.[path];
		if (
			previous.paths?.[path] === undefined &&
			operation &&
			createHash("sha256").update(JSON.stringify(operation)).digest("hex") ===
				digest
		) {
			const remaining = { ...current.paths };
			delete remaining[path];
			return { ...current, paths: remaining };
		}
	}
	const candidateProperties = (doc) =>
		doc.paths?.["/api/v2/admin/external-services"]?.post?.requestBody
			?.content?.["application/json"]?.schema?.properties;
	const endpoint = candidateProperties(previous)?.modelEndpointId;
	// #4439 also permits an explicit null on the candidate request. Preserve
	// every constraint on existing IDs and compare the rest of the document.
	if (
		endpoint?.type === "string" &&
		isDeepStrictEqual(candidateProperties(current)?.modelEndpointId, {
			anyOf: [endpoint, { type: "null" }],
		})
	) {
		const normalized = structuredClone(current);
		candidateProperties(normalized).modelEndpointId = endpoint;
		return normalized;
	}
	// #4438 introduced these three endpoints together.
	const paths = [
		"/api/v2/admin/external-services",
		"/api/v2/admin/external-services/commands",
		"/api/v2/me/external-service-authorizations",
	];
	if (
		paths.some((path) => previous.paths?.[path] !== undefined) ||
		paths.some((path) => current.paths?.[path] === undefined)
	)
		return current;
	const remainingPaths = { ...current.paths };
	for (const path of paths) delete remainingPaths[path];
	return { ...current, paths: remainingPaths };
}

function evaluationRemoval(previous, current) {
	const serialized = JSON.stringify(previous);
	if (
		!serialized.includes('"eval:data"') &&
		!serialized.includes('"evaluation.') &&
		!serialized.includes('"evaluation_dataset"') &&
		!Object.keys(previous.components?.schemas ?? {}).some((name) =>
			name.startsWith("Evaluation"),
		) &&
		!Object.keys(previous.paths ?? {}).some((path) =>
			path.startsWith("/api/v2/evaluation/"),
		)
	)
		return false;
	for (const [path] of Object.entries(previous.paths ?? {}))
		if (path.startsWith("/api/v2/evaluation/") && !current.paths?.[path])
			return true;
	for (const name of Object.keys(previous.components?.schemas ?? {}))
		if (name.startsWith("Evaluation") && !current.components?.schemas?.[name])
			return true;
	const beforeActions =
		previous.components?.schemas?.ScopedPlatformAuditActionV1?.enum ?? [];
	const afterActions =
		current.components?.schemas?.ScopedPlatformAuditActionV1?.enum ?? [];
	if (
		beforeActions.some(
			(action) =>
				action.startsWith("evaluation.") && !afterActions.includes(action),
		)
	)
		return true;
	for (const name of [
		"ScopedPlatformAuditProjectionV1",
		"ScopedPlatformAuditProjectionV2",
	]) {
		const before =
			previous.components?.schemas?.[name]?.properties?.subject?.properties
				?.kind?.enum ?? [];
		const after =
			current.components?.schemas?.[name]?.properties?.subject?.properties?.kind
				?.enum ?? [];
		if (
			before.some(
				(kind) => kind.startsWith("evaluation_") && !after.includes(kind),
			)
		)
			return true;
	}
	const removedScope = (before, after) => {
		if (
			!before ||
			!after ||
			typeof before !== "object" ||
			typeof after !== "object"
		)
			return false;
		if (
			before.properties?.scopes?.items?.enum?.some(
				(scope) =>
					scope.startsWith("eval:") &&
					!after.properties?.scopes?.items?.enum?.includes(scope),
			)
		)
			return true;
		return Object.keys(before).some((key) =>
			removedScope(before[key], after[key]),
		);
	};
	return removedScope(previous, current);
}

// Eval FileAccess adds only this signed optional execution tuple; never strip a published binding.
function normalizeEvaluationFileBinding3639(previous, current) {
	const before = previous.$defs ?? previous.components?.schemas;
	const after = current.$defs ?? current.components?.schemas;
	const prior = before?.FileAccessClaimsV1?.properties?.execution?.anyOf?.find(
		(value) => value.type === "object",
	);
	const next = after?.FileAccessClaimsV1?.properties?.execution?.anyOf?.find(
		(value) => value.type === "object",
	);
	if (
		(!prior && before?.FileAccessClaimsV1 !== undefined) ||
		!next ||
		prior?.properties?.evaluation !== undefined ||
		next.properties?.evaluation === undefined
	)
		return current;
	if (
		next.required?.includes("evaluation") ||
		createHash("sha256")
			.update(JSON.stringify(next.properties.evaluation))
			.digest("hex") !==
			"7a2f1d0e0e654c62461388c7eec6560d9eaea3ad61dbf5ce60a046c0f9e1d683"
	)
		return current;
	const copy = structuredClone(current);
	const schemas = copy.$defs ?? copy.components.schemas;
	delete schemas.FileAccessClaimsV1.properties.execution.anyOf.find(
		(value) => value.type === "object",
	).properties.evaluation;
	return copy;
}

// #3640: normalize only reviewed additions; common published additions remain guarded.
const evaluationAnalysis3640Patches = [
	[
		"components::schemas::ScopedPlatformAuditActionV1::enum",
		"c6f4d831ed4b5e545cc05f631c59d6bc1196774f46dfeb44f90ed399b002ea78",
		"audit",
	],
	[
		"paths::/api/v2/applications/{applicationId}/credentials::get::responses::200::content::application/json::schema::properties::items::items::properties::scopes::items::enum",
		"9503fb646dd1ed2b04d5046dc8f6a97af92750569dd23db69c94bf72f50f6f55",
		"scope",
	],
	[
		"paths::/api/v2/applications/{applicationId}/credentials::get::responses::200::content::application/json::schema::properties::items::items::properties::scopes::maxItems",
		"19581e27de7ced00ff1ce50b2047e7a567c76b1cbaebabe5ef03f7c3017bb5b7",
		"maximum",
	],
	[
		"paths::/api/v2/applications/{applicationId}/credentials::post::requestBody::content::application/json::schema::oneOf",
		"46406cc3e6019a504d0b91e6977ec7056480d3b26e405f1ffa2e1068488238bf",
		"nestedScopes",
	],
	[
		"paths::/api/v2/applications/{applicationId}/credentials::post::responses::200::content::application/json::schema::properties::metadata::properties::scopes::items::enum",
		"9503fb646dd1ed2b04d5046dc8f6a97af92750569dd23db69c94bf72f50f6f55",
		"scope",
	],
	[
		"paths::/api/v2/applications/{applicationId}/credentials::post::responses::200::content::application/json::schema::properties::metadata::properties::scopes::maxItems",
		"19581e27de7ced00ff1ce50b2047e7a567c76b1cbaebabe5ef03f7c3017bb5b7",
		"maximum",
	],
	[
		"paths::/api/v2/applications/{applicationId}/credentials::post::responses::201::content::application/json::schema::properties::metadata::properties::scopes::items::enum",
		"9503fb646dd1ed2b04d5046dc8f6a97af92750569dd23db69c94bf72f50f6f55",
		"scope",
	],
	[
		"paths::/api/v2/applications/{applicationId}/credentials::post::responses::201::content::application/json::schema::properties::metadata::properties::scopes::maxItems",
		"19581e27de7ced00ff1ce50b2047e7a567c76b1cbaebabe5ef03f7c3017bb5b7",
		"maximum",
	],
	[
		"paths::/api/v2/applications/{applicationId}/credentials/{credentialId}::delete::responses::200::content::application/json::schema::properties::metadata::properties::scopes::items::enum",
		"9503fb646dd1ed2b04d5046dc8f6a97af92750569dd23db69c94bf72f50f6f55",
		"scope",
	],
	[
		"paths::/api/v2/applications/{applicationId}/credentials/{credentialId}::delete::responses::200::content::application/json::schema::properties::metadata::properties::scopes::maxItems",
		"19581e27de7ced00ff1ce50b2047e7a567c76b1cbaebabe5ef03f7c3017bb5b7",
		"maximum",
	],
	[
		"paths::/api/v2/agents/{agentId}/feedback-summary",
		"27fe0a205d1b4995e5e412d83cfd68cb98516de0dbe38dc539175d09d9d2634c",
		"remove",
	],
	[
		"paths::/api/v2/evaluation/analysis/{experimentId}",
		"3486a78567ec08488b9560c0aeba34f22e233d00051627e6c49808b0fd942a36",
		"remove",
	],
	[
		"paths::/api/v2/evaluation/analysis/{experimentId}/samples/{sampleTaskId}",
		"35f2df79b742e329a369dc12a4122b279400b7e98a55099f2c01d89336fe7398",
		"remove",
	],
	[
		"paths::/api/v2/evaluation/choices",
		"7f0eb40b4b1570523352e5d65a4e091dd43c1ae60b394fbe502d7c6d1b263019",
		"remove",
	],
	[
		"paths::/api/v2/evaluation/history",
		"cdccacd6f64fabfc33a73c7a29c3985c7e6d0f2fa490e66d0f5317848bfa72b9",
		"remove",
	],
	[
		"paths::/api/v2/evaluation/worklist",
		"72a46d54335b0937a618ccdb41bf5f9755930cb09841843b0d0494b9c94a060c",
		"remove",
	],
	[
		"paths::/api/v2/task-feedback/{executionId}",
		"f890b41b80eb0b0382aeabf18f118b45513eb649b7670e65a68476c8c5902661",
		"remove",
	],
	[
		"components::schemas::EvaluationExperimentCreateV1::properties::comparisonTargets",
		"867f6bbfa43d9bf8c1a809ceec249f791308a3789d9993eae5c79d465892779c",
		"remove",
	],
	[
		"components::schemas::EvaluationExperimentPageV1::properties::items::items::properties::requestedEvidence",
		"45f4b2607e92d1064a785a489a1beb00c00c057f45f61697085791507623c3f3",
		"remove",
	],
	[
		"components::schemas::EvaluationExperimentV1::properties::comparisonTargets",
		"867f6bbfa43d9bf8c1a809ceec249f791308a3789d9993eae5c79d465892779c",
		"remove",
	],
	[
		"components::schemas::EvaluationScoreMetadataV1::properties::scoringModel",
		"8b88a9e6ad3b46c5e5cc91f3ab29817118f458caca109b2d28e98b0140f05119",
		"remove",
	],
	[
		"components::schemas::EvaluationScoreMetadataV1::properties::source",
		"6cca557709c4c2203450a02ad4acaa211e2ecdeffdb0c0b5a2a6050ca709151b",
		"remove",
	],
	[
		"components::schemas::EvaluationScoringContextV1::properties::scorer::properties::scoringModel",
		"8b88a9e6ad3b46c5e5cc91f3ab29817118f458caca109b2d28e98b0140f05119",
		"remove",
	],
	[
		"components::schemas::EvaluationScoringContextV1::properties::scorer::properties::source",
		"6cca557709c4c2203450a02ad4acaa211e2ecdeffdb0c0b5a2a6050ca709151b",
		"remove",
	],
	[
		"components::schemas::PersonalApiCredentialIssueRequestV1::properties::scopes::items::enum",
		"9503fb646dd1ed2b04d5046dc8f6a97af92750569dd23db69c94bf72f50f6f55",
		"scope",
	],
	[
		"components::schemas::PersonalApiCredentialIssueRequestV1::properties::scopes::maxItems",
		"19581e27de7ced00ff1ce50b2047e7a567c76b1cbaebabe5ef03f7c3017bb5b7",
		"maximum",
	],
	[
		"components::schemas::PersonalApiCredentialMetadataV1::properties::scopes::items::enum",
		"9503fb646dd1ed2b04d5046dc8f6a97af92750569dd23db69c94bf72f50f6f55",
		"scope",
	],
	[
		"components::schemas::PersonalApiCredentialMetadataV1::properties::scopes::maxItems",
		"19581e27de7ced00ff1ce50b2047e7a567c76b1cbaebabe5ef03f7c3017bb5b7",
		"maximum",
	],
	[
		"components::schemas::PersonalApiCredentialNarrowRequestV1::properties::scopes::items::enum",
		"9503fb646dd1ed2b04d5046dc8f6a97af92750569dd23db69c94bf72f50f6f55",
		"scope",
	],
	[
		"components::schemas::PersonalApiCredentialNarrowRequestV1::properties::scopes::maxItems",
		"19581e27de7ced00ff1ce50b2047e7a567c76b1cbaebabe5ef03f7c3017bb5b7",
		"maximum",
	],
	[
		"components::schemas::PersonalApiIdentityV1::properties::scopes::items::enum",
		"9503fb646dd1ed2b04d5046dc8f6a97af92750569dd23db69c94bf72f50f6f55",
		"scope",
	],
	[
		"components::schemas::PersonalApiIdentityV1::properties::scopes::maxItems",
		"19581e27de7ced00ff1ce50b2047e7a567c76b1cbaebabe5ef03f7c3017bb5b7",
		"maximum",
	],
	[
		"components::schemas::EvaluationAnalysisDetailV1",
		"d09d7d642eaa23f2aa3b5a6aebf9828391f64031239bc525970941be1da4e3c5",
		"remove",
	],
	[
		"components::schemas::EvaluationAnalysisSummaryV1",
		"eaaeb00dddc096b14a999cabb5cfcf603165089e2901ede1a4d2c21f09adeaf1",
		"remove",
	],
	[
		"components::schemas::EvaluationChoiceCatalogV1",
		"413723ebb4e7140ff473ee545915be3cff6540cb69a9adee12ee1edc67286255",
		"remove",
	],
	[
		"components::schemas::EvaluationHistoryV1",
		"d7feecb62cda8ef6077cb14e419bcc3425ca93df4229f210cd56d10a59f533fd",
		"remove",
	],
	[
		"components::schemas::EvaluationQueryTooLargeV1",
		"6b78e3339df5dc6fa8e4652bbb0a569956110d5c4d0e9cbfabaf4c711e3c4c7f",
		"remove",
	],
	[
		"components::schemas::EvaluationWorklistV1",
		"e9506e7542f35202e29e3522ae29fe475fa4c97f0422c3f896a19d090d746b04",
		"remove",
	],
	[
		"components::schemas::TaskFeedbackContextV1",
		"1c356b31c8e45f2e8f812945444b00a2b6e42a185a67dbd93648c6966142f359",
		"remove",
	],
	[
		"components::schemas::TaskFeedbackRecordV1",
		"ea265c52bcb28ba638d7058acbc6cfbc3a8c61755c889c8f99cd95e5963a1e1c",
		"remove",
	],
	[
		"components::schemas::TaskFeedbackSubmitV1",
		"a851f2a57625a93d0a00c217ca0dc3546906733921b6bd579f18b5819c082709",
		"remove",
	],
	[
		"components::schemas::TaskFeedbackSummaryQueryV1",
		"4d4f06a8fbf82d40df8da3aa89b73cd8746bdf6d934546f53b59866b3e59884a",
		"remove",
	],
	[
		"components::schemas::TaskFeedbackSummaryV1",
		"6eff11c474a4cbc4ce7d32fa8a2fa697bbc29b70e22ec77afd3ae36ab999adbc",
		"remove",
	],
].map(([path, pin, operation]) => ({ path: path.split("::"), pin, operation }));
function normalizeEvaluationAnalysis3640(previous, current) {
	if (!current.openapi || !previous.openapi) return { previous, current };
	const serialized = JSON.stringify([previous, current]);
	if (
		!serialized.includes('"eval:analyze"') &&
		!serialized.includes('"task.feedback.updated"')
	)
		return { previous, current };
	const digest = (value) =>
		value === undefined
			? null
			: createHash("sha256").update(JSON.stringify(value)).digest("hex");
	const read = (doc, path) => path.reduce((value, key) => value?.[key], doc);
	const matches = (value, patch) =>
		patch.operation === "audit"
			? Array.isArray(value) &&
				value[0] === "task.feedback.updated" &&
				value.filter((v) => v === "task.feedback.updated").length === 1
			: digest(value) === patch.pin;
	const writes = [];
	for (const patch of evaluationAnalysis3640Patches) {
		const before = read(previous, patch.path);
		const after = read(current, patch.path);
		if (
			patch.operation === "remove" &&
			[before, after].some(
				(value) => value !== undefined && !matches(value, patch),
			)
		)
			return { removed: true };
		if (
			patch.path.at(-1) === "enum" &&
			[before, after].some(
				(value) =>
					Array.isArray(value) &&
					value.includes("eval:analyze") &&
					!matches(value, patch),
			)
		)
			return { removed: true };
		if (matches(before, patch) && !matches(after, patch))
			return { removed: true };
		if (matches(before, patch)) writes.push(["previous", patch]);
		if (matches(after, patch)) writes.push(["current", patch]);
	}
	if (!writes.length) return { previous, current };
	const result = {
		previous: structuredClone(previous),
		current: structuredClone(current),
	};
	for (const [side, patch] of writes) {
		const parent = read(result[side], patch.path.slice(0, -1));
		const key = patch.path.at(-1);
		if (patch.operation === "audit") parent[key] = parent[key].slice(1);
		else if (patch.operation === "remove") delete parent[key];
		else if (patch.operation === "scope")
			parent[key] = parent[key].slice(0, -1);
		else if (patch.operation === "maximum") parent[key] = 8;
		else {
			const stripScopes = (value) => {
				if (!value || typeof value !== "object") return;
				const scope = value.properties?.scopes;
				if (
					scope?.maxItems === 9 &&
					scope.items?.enum?.at(-1) === "eval:analyze"
				) {
					scope.maxItems = 8;
					scope.items.enum.pop();
				}
				for (const child of Object.values(value)) stripScopes(child);
			};
			stripScopes(parent[key]);
		}
	}
	return result;
}

// #3871: only the reviewed V2 resource and optional custom-source bindings compose
// with earlier pinned additions. Authority, limits and metadata stay exact.
const workspaceSnapshot3871Pins = [
	[
		["paths", "/api/v2/me/workspace-snapshots"],
		"32b54f72f684d9607355413157b6b9067850b06f78739f2c0467833fe254534d",
	],
	[
		["paths", "/api/v2/workspace-snapshots"],
		"efa2bca5745eccf38c916f7c3b9acb848d3690267c7d354758f97fc290bdbf64",
	],
	[
		["paths", "/api/v2/workspace-snapshots/{snapshotId}"],
		"4798d61ef38a915ad427a406e0361bce86cfa4da551879890b4be22fd8866217",
	],
	[
		["components", "schemas", "WorkspaceSnapshotBindingV1"],
		"9056e3686a524a59ff95e6f1651538835c2435b83b01b3245432777e11adf0be",
	],
	[
		["components", "schemas", "WorkspaceSnapshotSourceV1"],
		"bf967d593fc1395eea24f7eb781ead34ea8268a5f2fc7d7943c726f1e47995e0",
	],
	[
		["components", "schemas", "WorkspaceSnapshotMetadataV1"],
		"43b3780aca521544ac325ef2fede8defab8e8b7bedccb973338f4ecfc71ac295",
	],
	[
		["components", "schemas", "WorkspaceSnapshotUploadRequestV1"],
		"7dc5c0c9fa3f55ad8d513410769e436273969eb1774b2a388dc4df7dc13c4b9f",
	],
];
const workspaceSnapshot3871SourceSchemas = [
	"AgentApplicationCreateRequestV2",
	"AgentApplicationUpdateRequestV2",
	"AgentApplicationProjectionV2",
	"AgentProjectionV2",
	"AgentDetailProjectionV1",
	"AgentConfigurationUpdateRequestV2",
];
function normalizeWorkspaceSnapshot3871(previous, current) {
	if (!previous.openapi || !current.openapi) return { previous, current };
	const read = (doc, path) => path.reduce((value, key) => value?.[key], doc);
	const present = (doc) =>
		workspaceSnapshot3871Pins.some(([path]) => read(doc, path) !== undefined);
	const before = present(previous);
	const after = present(current);
	if (!before && !after) return { previous, current };
	if (before && !after) return { invalid: true };
	const normalize = (doc) => {
		if (!present(doc)) return doc;
		for (const [path, pin] of workspaceSnapshot3871Pins) {
			const value = read(doc, path);
			if (
				value === undefined ||
				createHash("sha256").update(JSON.stringify(value)).digest("hex") !== pin
			)
				return undefined;
		}
		const normalized = structuredClone(doc);
		const update =
			normalized.components.schemas.AgentConfigurationUpdateRequestV2;
		if (update?.properties?.source !== undefined) {
			if (
				update.required?.includes("source") ||
				createHash("sha256")
					.update(JSON.stringify(update.properties.source))
					.digest("hex") !==
					"f063d4188082f704a9a23b02bf579b64fc33bfb295b98953520c6c78554b9903"
			)
				return undefined;
			delete update.properties.source;
		}
		const sources = workspaceSnapshot3871SourceSchemas.map(
			(name) => normalized.components.schemas[name]?.properties?.source,
		);
		sources.push(
			normalized.components.schemas.AgentApiCreationRequestV1?.anyOf?.[0]
				?.properties?.source,
		);
		for (const source of sources) {
			if (source === undefined) continue;
			if (!Array.isArray(source.anyOf)) return undefined;
			for (const option of source.anyOf) {
				const binding = option.properties?.workspaceSnapshots;
				if (option.properties?.kind?.const !== "custom") {
					if (binding !== undefined) return undefined;
					continue;
				}
				if (
					option.required?.includes("workspaceSnapshots") ||
					!isDeepStrictEqual(binding, {
						items: { $ref: "#/components/schemas/WorkspaceSnapshotBindingV1" },
						maxItems: 4,
						type: "array",
					})
				)
					return undefined;
				delete option.properties.workspaceSnapshots;
			}
		}
		for (const [path] of workspaceSnapshot3871Pins)
			delete read(normalized, path.slice(0, -1))[path.at(-1)];
		return normalized;
	};
	const normalizedPrevious = normalize(previous);
	const normalizedCurrent = normalize(current);
	if (!normalizedPrevious || !normalizedCurrent) return { invalid: true };
	return { previous: normalizedPrevious, current: normalizedCurrent };
}

// #4109: only the reviewed, bodyless, current-Owner recovery operation is additive.
// Normalize it on both sides before older independent additions, without admitting
// removal, changed published history, or any unrelated path/schema change.
function normalizeSkillHubProjectRecovery4109(previous, current) {
	const path =
		"/api/v2/skills/projects/{projectId}/publications/{operationId}/recover";
	const before = previous.paths?.[path];
	const after = current.paths?.[path];
	if (before === undefined && after === undefined) return { previous, current };
	const pinned =
		"1fd40cee56b6262b30948dd6f0129ec7a8a131e1eb05b99c906926181a7a5631";
	const matches = (value) =>
		createHash("sha256").update(JSON.stringify(value)).digest("hex") === pinned;
	const family = (value) =>
		value.openapi === "3.1.0" &&
		value.info?.title === "Agent Infra Pilot Browser Audit API" &&
		value.info?.version === "2.0.0";
	if (
		!family(previous) ||
		!family(current) ||
		after === undefined ||
		!matches(after) ||
		(before !== undefined && !matches(before))
	)
		return { invalid: true };
	const strip = (value) => {
		const normalized = { ...value, paths: { ...value.paths } };
		delete normalized.paths[path];
		return normalized;
	};
	return {
		previous: before === undefined ? previous : strip(previous),
		current: strip(current),
	};
}

// #4178: pin the two administrator reads and their bounded response contracts.
// Strip only this reviewed addition before independent historical compatibility checks.
// #4201 adds optional placement, ownership-reason, and quota-source fields.
// #4172 adds optional per-dimension Session request coverage.
function normalizeOperations4178(previous, current) {
	const paths = ["/api/v2/ops/history", "/api/v2/ops/resources"];
	const schemas = ["OperationsHistoryV2", "OperationsResourcesV2"];
	const selected = (value) => ({
		paths: paths.map((path) => value.paths?.[path]),
		schemas: schemas.map((name) => value.components?.schemas?.[name]),
	});
	const present = (value) =>
		[...selected(value).paths, ...selected(value).schemas].some(
			(entry) => entry !== undefined,
		);
	if (!present(previous) && !present(current)) return { previous, current };
	const matches = (value, hash) =>
		value.openapi === "3.1.0" &&
		value.info?.title === "Agent Infra Pilot Browser Audit API" &&
		value.info?.version === "2.0.0" &&
		createHash("sha256")
			.update(JSON.stringify(selected(value)))
			.digest("hex") === hash;
	const previousMatches = (value) =>
		matches(
			value,
			"121322d89a2faea2ff2d59d468695c0af2e8cbf32942c77db5be00599faadb9c",
		) ||
		matches(
			value,
			"8fc45f4384b35dcf0e0c05332994fd604dfbae825b94859e54d11eee83a9653e",
		) ||
		matches(
			value,
			"f60427983ca3e4c2a515bb632c7119b1d79949bf03460958d2838777f8af5af5",
		) ||
		matches(
			value,
			"f04e3f3ce0657eda36c2f134f8a3c089487543795d39b0daa23ae63a0076cecb",
		);
	if (
		!matches(
			current,
			"f04e3f3ce0657eda36c2f134f8a3c089487543795d39b0daa23ae63a0076cecb",
		) ||
		(present(previous) && !previousMatches(previous))
	)
		return { invalid: true };
	const strip = (value) => {
		const result = {
			...value,
			paths: { ...value.paths },
			components: {
				...value.components,
				schemas: { ...value.components.schemas },
			},
		};
		for (const path of paths) delete result.paths[path];
		for (const name of schemas) delete result.components.schemas[name];
		return result;
	};
	return {
		previous: present(previous) ? strip(previous) : previous,
		current: strip(current),
	};
}

// #4264 and #5582 pin the material endpoints and audit actions before comparing older contracts.
function normalizeMaterialDelivery4264(document) {
	if (!document.openapi) return document;
	const copy = structuredClone(document);
	const paths = {
		"/api/v2/applications/{applicationId}/credential-material-deliveries":
			"2968dcd12d52924abf943953c8fbe2d9b784a441378cee11098c964c7b7ae01d",
		"/api/v2/applications/{applicationId}/credential-material-deliveries/lookup":
			"c019307d5d17961e5e65e402b9485e3a85d04e5efa93d0f08a82b177e02bf630",
		"/api/v2/applications/{applicationId}/credential-material-deliveries/{attemptId}":
			"ea3a6d6f243a1d7104dbff615b6b92dd812ecd395193bbdda60018d37e26f39c",
		"/api/v2/applications/{applicationId}/credential-material-deliveries/{attemptId}/confirm":
			"2e6d42b91fd20979dc4413e6cdfd3c90ed1b2885549444ced966302bbfcc07f8",
		"/api/v2/applications/{applicationId}/credential-material-deliveries/{attemptId}/receive":
			"6c6aa8ff28bc7070b38cecab624895de19beede5dea101f6454a5ef6f83e8f73",
	};
	for (const [path, digest] of Object.entries(paths)) {
		if (copy.paths?.[path] === undefined) continue;
		if (
			createHash("sha256")
				.update(JSON.stringify(copy.paths[path]))
				.digest("hex") !== digest
		)
			return document;
		delete copy.paths[path];
	}
	const additions = [
		"application.credential.material.intent",
		"application.credential.material.claimed",
		"application.credential.material.issued",
		"application.credential.material.rotated",
		"application.credential.material.transmitted",
		"application.credential.material.accepted",
		"application.credential.material.unknown",
		"application.credential.material.expired",
	];
	let invalid = false;
	function visit(value) {
		if (!value || typeof value !== "object") return;
		if (
			Array.isArray(value.enum) &&
			value.enum.some((action) => additions.includes(action))
		) {
			const selected = value.enum.filter((action) =>
				String(action).startsWith("application.credential.material."),
			);
			if (!sameValue(selected, additions)) {
				invalid = true;
				return;
			}
			value.enum = value.enum.filter((action) => !additions.includes(action));
		}
		for (const child of Object.values(value)) visit(child);
	}
	visit(copy);
	return invalid ? document : copy;
}

// #4991 adds the protected permit endpoint under the existing WorkspaceCheckpointBearer scheme.
function normalizeWorkspaceCheckpointAdmission(document) {
	const paths = [
		[
			"/internal/v1/runtime/workspace-checkpoints/admissions",
			"22a6395541c2584fe8e10d8d2c0d0210d91823beec056fa66465d84b80c00222",
		],
		[
			"/internal/runtime/v1/workspace-checkpoints/control",
			"e4f8649977d0a13aed699995aa3a9305763363dc1d59b808c1aa4021d3d4feb9",
		],
	];
	const binding = paths.find(([path]) => document.paths?.[path] !== undefined);
	if (!binding) return { document, found: false };
	const [path, digest] = binding;
	const operation = document.paths?.[path];
	if (
		createHash("sha256").update(JSON.stringify(operation)).digest("hex") !==
		digest
	)
		return { document, found: true, invalid: true };
	const copy = structuredClone(document);
	delete copy.paths[path];
	return { document: copy, found: path };
}

// #5834 adds only these optional properties to the two negotiated V2 reads.
function normalizeNativeInvocationReadback(document) {
	const schemas = document.components?.schemas;
	const history = schemas?.ConversationDetailProjectionV2;
	const variants = schemas?.ExecutionDetailProjectionV2?.oneOf ?? [];
	const slots = [
		[history, "nativeInvocations"],
		...variants.flatMap((variant) => [
			[variant, "invocation"],
			[variant, "skillLoad"],
		]),
	];
	const name = "x-platform-native-invocation";
	const paths = [
		"/api/v2/conversations/{conversationId}",
		"/api/v2/conversations/{conversationId}/executions/{executionId}",
	];
	const headers = paths.map(
		(path) =>
			document.paths?.[path]?.get?.parameters?.filter(
				(parameter) => parameter.name === name,
			) ?? [],
	);
	const additions = slots.map(([schema, key]) => schema?.properties?.[key]);
	if (
		additions.every((field) => field === undefined) &&
		headers.every((values) => values.length === 0)
	)
		return { document, found: false };
	if (
		variants.length !== 2 ||
		slots.some(([schema, key]) => schema?.required?.includes(key)) ||
		!headers.every((values) =>
			sameValue(values, [
				{ in: "header", name, schema: { const: "1", type: "string" } },
			]),
		) ||
		createHash("sha256").update(JSON.stringify(additions)).digest("hex") !==
			"9447f804c937bdded7dc0f094e9e228b49673a86360d0613722402a50b370237"
	)
		return { document, found: true, invalid: true };
	const copy = structuredClone(document);
	const copySchemas = copy.components.schemas;
	delete copySchemas.ConversationDetailProjectionV2.properties
		.nativeInvocations;
	for (const variant of copySchemas.ExecutionDetailProjectionV2.oneOf) {
		delete variant.properties.invocation;
		delete variant.properties.skillLoad;
	}
	for (const path of paths) {
		const operation = copy.paths[path].get;
		operation.parameters = operation.parameters.filter(
			(parameter) => parameter.name !== name,
		);
	}
	return { document: copy, found: true };
}

// #5962: the extra execution-detail facts are visible only after version opt-in.
function normalizeSkillEvidenceReadback(document) {
	const variants =
		document.components?.schemas?.ExecutionDetailProjectionV2?.oneOf ?? [];
	const name = "x-platform-skill-evidence";
	const path =
		"/api/v2/conversations/{conversationId}/executions/{executionId}";
	const headers =
		document.paths?.[path]?.get?.parameters?.filter(
			(parameter) => parameter.name === name,
		) ?? [];
	const fields = variants.map((variant) => variant.properties?.skillEvidence);
	if (fields.every((field) => field === undefined) && headers.length === 0)
		return { document, found: false };
	if (
		variants.length !== 2 ||
		variants.some((variant) => variant.required?.includes("skillEvidence")) ||
		!sameValue(headers, [
			{ in: "header", name, schema: { const: "1", type: "string" } },
		]) ||
		createHash("sha256").update(JSON.stringify(fields)).digest("hex") !==
			"cb84104c0cb5f730e2694ceb7752edbf24cc8815b89f94fe71e0a5b5d9eaa114"
	)
		return { document, found: true, invalid: true };
	const copy = structuredClone(document);
	for (const variant of copy.components.schemas.ExecutionDetailProjectionV2
		.oneOf)
		delete variant.properties.skillEvidence;
	const operation = copy.paths[path].get;
	operation.parameters = operation.parameters.filter(
		(parameter) => parameter.name !== name,
	);
	return { document: copy, found: true };
}

// #4989 and #4991 allow exact checkpoint facts on Conversation reads gated by the V2 opt-in.
function normalizeWorkspaceCheckpointFact(document) {
	const copy = structuredClone(document);
	const schema = copy.components?.schemas ?? copy.$defs;
	const detail = schema?.ConversationDetailProjectionV2;
	const status = detail?.properties?.workspaceCheckpointStatus;
	const slots = [
		schema?.ConversationSseMessageV2?.anyOf,
		schema?.ConversationDetailProjectionV2?.properties?.events?.items?.anyOf,
		...(schema?.ExecutionDetailProjectionV2?.oneOf ?? []).map(
			(variant) => variant.properties?.events?.items?.anyOf,
		),
	];
	const isCheckpoint = (option) =>
		option?.properties?.type?.const === "execution.workspace_checkpoint";
	const additions = slots.filter((options) => options?.some(isCheckpoint));
	const name = "x-platform-workspace-checkpoint-events";
	const operations = [
		"/api/v2/conversations/{conversationId}",
		"/api/v2/conversations/{conversationId}/events",
		"/api/v2/conversations/{conversationId}/executions/{executionId}",
	].map((path) => copy.paths?.[path]?.get);
	const headers = operations.map(
		(operation) =>
			operation?.parameters?.filter((parameter) => parameter.name === name) ??
			[],
	);
	if (
		status === undefined &&
		additions.length === 0 &&
		headers.every((values) => values.length === 0)
	)
		return { document, found: false, invalid: false };
	if (
		additions.length !== (copy.$defs ? 1 : 4) ||
		(copy.openapi &&
			!headers.every((values) =>
				sameValue(values, [
					{ in: "header", name, schema: { const: "1", type: "string" } },
				]),
			))
	)
		return { document, found: true, invalid: true };
	const expected = copy.$defs
		? "cf7e9e37b69cddd064e1bd7aa5940e7d0dda2200945fd349ec113525861e0360"
		: "aa4af93cc8a799629db668aa7ea7511522b035b900c7a32350e47f23a110bd0f";
	for (const options of additions) {
		const addition = options.at(-1);
		if (
			!isCheckpoint(addition) ||
			options.filter(isCheckpoint).length !== 1 ||
			createHash("sha256").update(JSON.stringify(addition)).digest("hex") !==
				expected
		)
			return { document, found: true, invalid: true };
		options.pop();
	}
	for (const operation of operations) {
		if (operation?.parameters)
			operation.parameters = operation.parameters.filter(
				(parameter) => parameter.name !== name,
			);
	}
	if (status !== undefined) {
		if (
			!copy.openapi ||
			detail.required?.includes("workspaceCheckpointStatus") ||
			!isDeepStrictEqual(status, {
				type: "string",
				enum: ["over_limit", "discarded", "restore_failed"],
			})
		)
			return { document, found: true, invalid: true };
		delete detail.properties.workspaceCheckpointStatus;
	}
	return {
		document: copy,
		found: true,
		invalid: false,
		statusPublished: status !== undefined,
	};
}

// #4266: only the explicitly negotiated archive projection/control addition.
// Pin the new leaves; all existing authority, cursor and response fields still
// pass through the historical compatibility checks below.
function normalizeConversationArchive4266(document) {
	const copy = structuredClone(document);
	const schemas = copy.components?.schemas ?? copy.$defs ?? {};
	const digest = (value) =>
		createHash("sha256").update(JSON.stringify(value)).digest("hex");
	let found = false;
	const leaves = [];
	let invalid = false;
	function visit(value, host) {
		if (!value || typeof value !== "object") return value;
		if (Array.isArray(value)) return value.map((v) => visit(v, host));
		if (value.properties?.archive !== undefined) {
			if (
				![
					"ConversationDetailProjectionV2",
					"ExecutionDetailProjectionV2",
				].includes(host) ||
				value.required?.includes("archive") ||
				digest(value.properties.archive) !==
					"2fb4b60bf6324552aca212422c4284778c1cd75f61a16b8cc4a2e9e18ad95b1a"
			) {
				invalid = true;
			} else {
				delete value.properties.archive;
				leaves.push(host);
				found = true;
			}
		}
		for (const [key, child] of Object.entries(value))
			value[key] = visit(child, host);
		return value;
	}
	for (const name of [
		"ConversationDetailProjectionV2",
		"ExecutionDetailProjectionV2",
	])
		if (schemas[name]) visit(schemas[name], name);
	const stream = schemas.ConversationSseMessageV2;
	if (stream?.anyOf) {
		stream.anyOf = stream.anyOf.filter((option) => {
			if (option.properties?.type?.const !== "execution.archive") return true;
			if (
				digest(option) !==
				"2d0c44f22fd44128ee7f96a41eba0c3735312b94d257b52ca04e0bced00ead94"
			) {
				invalid = true;
				return true;
			}
			found = true;
			leaves.push("control");
			return false;
		});
	}
	for (const path of [
		"/api/v2/conversations/{conversationId}",
		"/api/v2/conversations/{conversationId}/events",
		"/api/v2/conversations/{conversationId}/executions/{executionId}",
	]) {
		const operation = copy.paths?.[path]?.get;
		if (!operation?.parameters) continue;
		operation.parameters = operation.parameters.filter((parameter) => {
			if (parameter.name !== "x-platform-conversation-archive") return true;
			if (
				!sameValue(parameter, {
					in: "header",
					name: "x-platform-conversation-archive",
					schema: { const: "1", type: "string" },
				})
			) {
				invalid = true;
				return true;
			}
			found = true;
			leaves.push(path);
			return false;
		});
	}
	return { document: copy, found, leaves, invalid };
}

// #5286 adds only the authenticated, versioned archive recovery route.
function normalizeArchiveRecovery5286(document) {
	const path =
		"/api/v2/conversations/{conversationId}/executions/{executionId}/archive-recovery";
	const operation = document.paths?.[path];
	if (operation === undefined) return { document, found: false };
	const invalid =
		document.openapi !== "3.1.0" ||
		document.info?.title !== "Agent Infra Pilot Browser Audit API" ||
		document.info.version !== "2.0.0" ||
		createHash("sha256").update(JSON.stringify(operation)).digest("hex") !==
			"8f7541d1564bd6b3bb646aa53078fa4edf2fb4022a0f28e3c042bcaebbe17d57";
	const paths = { ...document.paths };
	delete paths[path];
	return { document: { ...document, paths }, found: true, invalid };
}

// #4515/#4518 publishes V3 lookup. #5834 expands its request body to the existing V1/V2 shapes.
function normalizeNativeCapabilityLookupAddition(previous, current) {
	const path =
		"/api/v2/conversations/{conversationId}/native-capability/lookup";
	const prior = previous.paths?.[path];
	const addition = current.paths?.[path];
	if (!addition) return current;
	const digest = (value) =>
		createHash("sha256").update(JSON.stringify(value)).digest("hex");
	const originalDigest =
		"6981d08c3dc553edb35f58974add0fb0bc135a1b48468e8407d9241e3fe504af";
	const normalized = structuredClone(current);
	if (digest(addition) !== originalDigest) {
		const schema =
			addition.post?.requestBody?.content?.["application/json"]?.schema;
		const variants = schema?.anyOf;
		const reference = (version) => ({
			$ref: `#/components/schemas/NativeCapabilityInvocationRequestV${version}`,
		});
		if (!sameValue(schema, { anyOf: [1, 2, 3].map(reference) })) return current;
		normalized.paths[path].post.requestBody.content["application/json"].schema =
			variants[2];
		if (digest(normalized.paths[path]) !== originalDigest) return current;
		if (prior !== undefined && digest(prior) !== originalDigest) return current;
		if (prior !== undefined) return normalized;
	} else if (prior !== undefined) {
		return current;
	}
	delete normalized.paths[path];
	return normalized;
}

// #4627 adds a single reviewed Pilot operation alongside earlier approved additions.
function normalizeBrowserHandoffPageAddition(previous, current) {
	const path =
		"/api/v1/conversations/{conversationId}/executions/{executionId}/browser/handoffs/{handoffId}/page";
	const operation = current.paths?.[path];
	if (
		current.openapi !== "3.1.0" ||
		previous.openapi !== current.openapi ||
		!isDeepStrictEqual(previous.info, current.info) ||
		current.info?.title !== "Agent Infra Pilot Browser API" ||
		current.info.version !== "1.0.0" ||
		previous.paths?.[path] !== undefined ||
		!operation ||
		sandboxDigest(operation) !==
			"8a6c3a33e4ab3edd1f7cd360e038cd24ff7da25d102c8bd090849a6d98d11864"
	)
		return current;
	const paths = { ...current.paths };
	delete paths[path];
	return { ...current, paths };
}

// #4627/#4628 add scoped controls to existing Runtime V3 operations.
function isSessionBrowserControlAddition(previous, current) {
	if (
		current.openapi !== "3.1.0" ||
		previous.openapi !== current.openapi ||
		!isDeepStrictEqual(previous.info, current.info) ||
		current.info?.title !== "Agent Infra RuntimeHost Contract" ||
		current.info.version !== "3.0.0"
	)
		return false;
	const schemas = { ...current.components?.schemas };
	for (const group of [
		{
			// The original V3 form and the page-capable form both allow legacy unscoped revoke data.
			names: [
				"RuntimeBrowserHandoffRequestV3",
				"RuntimeBrowserHandoffResponseV3",
			],
			before: [
				"2d05da302f1cd70368399ddd0c876349056208c691e0966cd503b143c998b6fe",
				"c08c6b93473109c31c745d3805e1312b4cbe168cc828b2e0a629c7428e1f493b",
			],
			after: "67cac5d21c6ca73f21b9ebbcdb626ca0ef5cda964ace7c93bd715b6750fcd8fa",
		},
		{
			// Pin the event union together with its referenced component and the optional verifyOnly command.
			names: [
				"RuntimeEvent",
				"RuntimeBrowserRequestEventV2",
				"RuntimeBrowserSideEffectConfirmationRequestV3",
			],
			before: [
				"d7a0bec5aec9e7df0e817128c3b59ee4801410de8265eadf6181520bbc069f9b",
			],
			after: "0a308bf2b41e1d11ca556310fb36136128926d5913a48b0501a8be65070b1370",
		},
	]) {
		const before = group.names.map(
			(name) => previous.components?.schemas?.[name],
		);
		const after = group.names.map((name) => schemas[name]);
		if (isDeepStrictEqual(before, after)) continue;
		if (
			!group.before.includes(sandboxDigest(before)) ||
			sandboxDigest(after) !== group.after
		)
			return false;
		for (const [index, name] of group.names.entries()) {
			if (before[index] === undefined) delete schemas[name];
			else schemas[name] = before[index];
		}
	}
	return isDeepStrictEqual(previous, {
		...current,
		components: { ...current.components, schemas },
	});
}

function normalizeAgentDefaultPayerPreviewHeader(previous, current) {
	const path = "/api/v2/agent-applications/model-candidates";
	const operation = current.paths?.[path]?.post;
	if (!operation?.parameters?.length) return current;
	if (!isAgentDefaultPayerPreviewKeyOpenApiAddition(previous, current))
		return current;
	const normalized = structuredClone(current);
	delete normalized.paths[path].post.parameters;
	normalized.paths[path].post.description =
		previous.paths?.[path]?.post?.description ??
		"Active browser session only; no Authorization header or query. Template readiness and current user authority are checked. No Key, Agent or application is persisted. Responses are no-store; submission independently revalidates the Key, template and models.";
	return normalized;
}

function evaluateBreakingChanges(originalPrevious, currentDocument) {
	const originalCurrent = normalizeAgentDefaultPayerPreviewHeader(
		originalPrevious,
		currentDocument,
	);
	const beforeBusy = normalizeWecomBusyCommandReceiptAddition(
		originalPrevious,
		originalCurrent,
	);
	if (beforeBusy !== originalCurrent)
		return findBreakingChanges(originalPrevious, beforeBusy);
	const beforePage = normalizeBrowserHandoffPageAddition(
		originalPrevious,
		originalCurrent,
	);
	if (beforePage !== originalCurrent)
		return findBreakingChanges(originalPrevious, beforePage);
	if (isSessionBrowserControlAddition(originalPrevious, originalCurrent))
		return [];
	if (
		originalPrevious.info?.title === "Agent Infra Pilot Browser Audit API" &&
		originalCurrent.info?.title === originalPrevious.info.title &&
		originalPrevious.info.version === "2.0.0" &&
		originalCurrent.info.version === originalPrevious.info.version
	) {
		// #4686 adds one response to begin. Compare the rest against the original V2 guards.
		const path = "/api/connection-installations";
		const before = originalPrevious.paths?.[path]?.post?.responses?.["409"];
		const after = originalCurrent.paths?.[path]?.post?.responses?.["409"];
		if (before !== undefined || after !== undefined) {
			const original = {
				description:
					"Installation needs administrator review (ACTION_UNAVAILABLE), or the idempotency key conflicts (INVALID_REQUEST)",
				content: {
					"application/json": {
						schema: { $ref: "#/components/schemas/PilotProtocolErrorV1" },
					},
				},
			};
			const reviewed = {
				...original,
				description:
					"Installation is unsupported in this Session or needs administrator review (ACTION_UNAVAILABLE), or the idempotency key conflicts (INVALID_REQUEST)",
				headers: {
					"x-connection-installation-refusal-reason": {
						required: false,
						schema: { type: "string", enum: ["unsupported_session"] },
					},
				},
			};
			const revisions = [undefined, original, reviewed];
			const previousRevision = revisions.findIndex((value) =>
				isDeepStrictEqual(before, value),
			);
			const currentRevision = revisions.findIndex((value) =>
				isDeepStrictEqual(after, value),
			);
			if (
				originalPrevious.openapi !== "3.1.0" ||
				originalCurrent.openapi !== "3.1.0" ||
				previousRevision < 0 ||
				currentRevision < 1 ||
				currentRevision < previousRevision
			)
				return [
					"removed or changed Connection installation begin conflict response",
				];
			const strip = (value) => {
				const normalized = structuredClone(value);
				delete normalized.paths[path].post.responses["409"];
				return normalized;
			};
			return findBreakingChanges(
				before === undefined ? originalPrevious : strip(originalPrevious),
				strip(originalCurrent),
			);
		}
		const paths = { ...originalCurrent.paths };
		// #4443 and #4444 add session-scoped employee and Agent Relay selection.
		for (const [path, hash] of Object.entries({
			"/api/v2/agents/{agentId}/relay-authorization-services":
				"55ed9141ee0fed933382e6eb838bb86035d3d831bc85b0dcd66a6d6a99dbf96f",
			"/api/v2/agents/{agentId}/relay-authorizations/{serviceId}":
				"3c3dc06427484309ce3c187dedce1f5bd1b47e17af02f73bd2272d1faf2259cf",
			"/api/v2/me/relay-authorization-services":
				"c2a77ab1878c925eb5b8d36597371fd37aa9ce48359363d56feacc012d5e56fb",
			"/api/v2/me/relay-authorizations/{serviceId}":
				"ecb0c1d9d4e44109a80dba020afecedd3b59562982ae407181defaf6f1416fb7",
		})) {
			if (
				!originalPrevious.paths?.[path] &&
				paths[path] &&
				createHash("sha256")
					.update(JSON.stringify(paths[path]))
					.digest("hex") === hash
			)
				delete paths[path];
		}
		for (const [endpoint, hash] of Object.entries({
			access:
				"03f70950b1b68c3f906128e7ada6fc75c8e5bca7f3fe792155795421a35b8dd4",
			socket:
				"179cbf8b907bc71ff8c24c9941dbb8712cab84c9d58670f437cd79d4f3259b97",
			ssh: "64697247a0067d65a7b9b55e5eae54ce4c5e63039554f3545bb4d05f7002632f",
		})) {
			const path = `/api/v2/agents/{agentId}/maintenance-terminal/${endpoint}`;
			if (
				!originalPrevious.paths?.[path] &&
				paths[path] &&
				createHash("sha256")
					.update(JSON.stringify(paths[path]))
					.digest("hex") === hash
			)
				delete paths[path];
		}
		if (
			Object.keys(paths).length !==
			Object.keys(originalCurrent.paths ?? {}).length
		)
			return findBreakingChanges(originalPrevious, {
				...originalCurrent,
				paths,
			});
	}
	// This deployment-only document has inline schemas. Preserve every existing operation exactly.
	if (
		originalPrevious.openapi !== undefined &&
		originalPrevious.info?.title === "Standard template deployment release" &&
		originalPrevious.info?.version === "1.0.0"
	) {
		if (isDeepStrictEqual(originalPrevious, originalCurrent)) return [];
		const priorSurface = structuredClone(originalCurrent);
		for (const [action, digest] of Object.entries({
			result:
				"280ae565756e9e6c1e083e206d436c3aa0bc4f0f4a9c7b131fe63f86e43d975d",
			register:
				"324326a81182eb7047e230a8c1c3b812ec18d758a4d7c3d1d51fb4ab984ca0de",
			registration:
				"37734d55b6b24c683580385bdfb66ba86c9dbea014fb6f929d499bf9c7476599",
			"revoke-registration":
				"6642d7cfc92668c197d6f11b252c3ddcc863c8d16bde5bd74101b213782f1b9f",
			"agent-worker-ready":
				"0553a4804f029b5d3d8dea96ef1d6474c3b2a7a6462b86471dd17c829986823d",
		})) {
			const path = `/internal/ops/standard-template-releases/{releaseId}/${action}`;
			const addition = priorSurface.paths?.[path];
			if (
				originalPrevious.paths?.[path] === undefined &&
				addition &&
				createHash("sha256").update(JSON.stringify(addition)).digest("hex") ===
					digest
			)
				delete priorSurface.paths[path];
		}
		if (isDeepStrictEqual(originalPrevious, priorSurface)) return [];
		return ["changed single-Agent template release OpenAPI contract"];
	}
	for (const normalize of [normalizeArchiveRecovery5286]) {
		const before = normalize(originalPrevious);
		const after = normalize(originalCurrent);
		if (before.invalid || after.invalid || (before.found && !after.found))
			return [
				"removed or changed published original Turn archive recovery contract",
			];
		if (after.found)
			return findBreakingChanges(before.document, after.document);
	}
	const nativeLookup = normalizeNativeCapabilityLookupAddition(
		originalPrevious,
		originalCurrent,
	);
	if (nativeLookup !== originalCurrent)
		return findBreakingChanges(originalPrevious, nativeLookup);
	const workspaceArchive = normalizeWorkspaceArchiveWrite(
		originalPrevious,
		originalCurrent,
	);
	if (workspaceArchive !== originalCurrent)
		return findBreakingChanges(originalPrevious, workspaceArchive);
	const workspaceRetention = normalizeWebWorkspaceRetention(
		originalPrevious,
		originalCurrent,
	);
	if (workspaceRetention !== originalCurrent)
		return findBreakingChanges(originalPrevious, workspaceRetention);
	const webConversationTitle = normalizeWebConversationTitle4980(
		originalPrevious,
		originalCurrent,
	);
	if (webConversationTitle.current !== originalCurrent)
		return findBreakingChanges(
			webConversationTitle.previous,
			webConversationTitle.current,
		);
	const externalService = normalizeExternalServiceOpenApiAdditions(
		originalPrevious,
		originalCurrent,
	);
	if (externalService !== originalCurrent)
		return findBreakingChanges(originalPrevious, externalService);
	// Normalize this exact additive metadata before the older pinned proofs. Otherwise
	// every older proof rejects the extra field and repeats its normalization branches.
	const recovery = normalizeConnectionResponseCredentialRecoveryMetadata(
		originalPrevious,
		originalCurrent,
	);
	if (recovery !== originalCurrent)
		return findBreakingChanges(originalPrevious, recovery);
	// Once published, the added endpoints/actions cannot be removed through normalization.
	const prefix4264 =
		"/api/v2/applications/{applicationId}/credential-material-deliveries";
	const priorPaths4264 = Object.keys(originalPrevious.paths ?? {}).filter(
		(path) => path.startsWith(prefix4264),
	);
	if (
		priorPaths4264.some((path) => originalCurrent.paths?.[path] === undefined)
	)
		return ["removed published application material endpoint"];
	const beforeActions4264 =
		originalPrevious.components?.schemas?.ScopedPlatformAuditActionV1?.enum ??
		[];
	const afterActions4264 =
		originalCurrent.components?.schemas?.ScopedPlatformAuditActionV1?.enum ??
		[];
	if (
		beforeActions4264.some(
			(action) =>
				String(action).startsWith("application.credential.material.") &&
				!afterActions4264.includes(action),
		)
	)
		return ["removed published application material audit action"];

	const beforeAdmission =
		normalizeWorkspaceCheckpointAdmission(originalPrevious);
	const afterAdmission = normalizeWorkspaceCheckpointAdmission(originalCurrent);
	if (
		beforeAdmission.invalid ||
		afterAdmission.invalid ||
		(beforeAdmission.found && beforeAdmission.found !== afterAdmission.found)
	)
		return ["removed or changed workspace checkpoint admission contract"];
	const beforeCheckpoint = normalizeWorkspaceCheckpointFact(
		beforeAdmission.document,
	);
	const afterCheckpoint = normalizeWorkspaceCheckpointFact(
		afterAdmission.document,
	);
	if (
		beforeCheckpoint.invalid ||
		afterCheckpoint.invalid ||
		(beforeCheckpoint.found && !afterCheckpoint.found) ||
		(beforeCheckpoint.statusPublished && !afterCheckpoint.statusPublished)
	)
		return [
			"removed or changed negotiated workspace checkpoint event contract",
		];
	const beforeArchive = normalizeConversationArchive4266(
		beforeCheckpoint.document,
	);
	const afterArchive = normalizeConversationArchive4266(
		afterCheckpoint.document,
	);
	if (
		beforeArchive.invalid ||
		afterArchive.invalid ||
		(beforeArchive.found &&
			!sameValue(beforeArchive.leaves, afterArchive.leaves))
	)
		return ["removed or changed negotiated Conversation archive contract"];
	const beforeInvocation = normalizeNativeInvocationReadback(
		beforeArchive.document,
	);
	const afterInvocation = normalizeNativeInvocationReadback(
		afterArchive.document,
	);
	if (
		beforeInvocation.invalid ||
		afterInvocation.invalid ||
		(beforeInvocation.found && !afterInvocation.found)
	)
		return [
			"removed or changed negotiated native invocation readback contract",
		];
	const beforeSkillEvidence = normalizeSkillEvidenceReadback(
		beforeInvocation.document,
	);
	const afterSkillEvidence = normalizeSkillEvidenceReadback(
		afterInvocation.document,
	);
	if (
		beforeSkillEvidence.invalid ||
		afterSkillEvidence.invalid ||
		(beforeSkillEvidence.found && !afterSkillEvidence.found)
	)
		return ["removed or changed negotiated Skill evidence readback contract"];
	let previousValue = normalizeMaterialDelivery4264(
		beforeSkillEvidence.document,
	);
	let currentValue = normalizeMaterialDelivery4264(afterSkillEvidence.document);
	// #4236: allow the reviewed additive operations query and keep the rest of
	// the document under its existing historical compatibility checks.
	const taskPath = "/api/v2/ops/tasks";
	const taskPathWasPublished = previousValue.paths?.[taskPath] !== undefined;
	const taskPathIsPresent = currentValue.paths?.[taskPath] !== undefined;
	if (taskPathWasPublished || taskPathIsPresent) {
		// Ordered variants preserve the exact published shape and forbid downgrades.
		const contracts = [
			"912bf08730614b1fa08c6f01a4a61285c56894550a6daf85a37d8dc62239ccd0",
			"90ca3a86713c830a5b18a298659ae59989a3be6cbd77a4991a3fcfd3236a5681",
		];
		const variant = (value) => {
			if (
				value.openapi !== "3.1.0" ||
				value.info?.title !== "Agent Infra Pilot Browser Audit API" ||
				value.info?.version !== "2.0.0" ||
				!value.paths?.[taskPath]
			)
				return -1;
			return contracts.indexOf(
				createHash("sha256")
					.update(JSON.stringify(value.paths[taskPath]))
					.digest("hex"),
			);
		};
		const previous = variant(previousValue);
		const current = variant(currentValue);
		if (
			current < 0 ||
			(taskPathWasPublished && (previous < 0 || current < previous))
		)
			return ["removed or changed published operations task contract"];
		const strip = (value) => {
			const paths = { ...value.paths };
			delete paths[taskPath];
			return { ...value, paths };
		};
		currentValue = strip(currentValue);
		if (taskPathWasPublished) previousValue = strip(previousValue);
	}

	const operations4178 = normalizeOperations4178(previousValue, currentValue);
	if (operations4178.invalid)
		return ["removed or changed published operations contract"];
	if (
		operations4178.previous !== previousValue ||
		operations4178.current !== currentValue
	)
		return findBreakingChanges(operations4178.previous, operations4178.current);

	const recovery4109 = normalizeSkillHubProjectRecovery4109(
		previousValue,
		currentValue,
	);
	if (recovery4109.invalid)
		return ["removed or changed published Skill project recovery contract"];
	if (
		recovery4109.previous !== previousValue ||
		recovery4109.current !== currentValue
	)
		return findBreakingChanges(recovery4109.previous, recovery4109.current);

	const uploadRateLimit = normalizeUploadRateLimitErrorCodeAddition(
		previousValue,
		currentValue,
	);
	if (!sameValue(uploadRateLimit, currentValue))
		return findBreakingChanges(previousValue, uploadRateLimit);
	const snapshots = normalizeWorkspaceSnapshot3871(previousValue, currentValue);
	if (snapshots.invalid)
		return ["removed or changed published workspace snapshot contract"];
	if (
		snapshots.previous !== previousValue ||
		snapshots.current !== currentValue
	)
		return findBreakingChanges(snapshots.previous, snapshots.current);
	const analysis3640 = normalizeEvaluationAnalysis3640(
		previousValue,
		currentValue,
	);
	if (analysis3640.removed)
		return ["removed or changed published Eval analysis contract"];
	if (
		analysis3640.previous !== previousValue ||
		analysis3640.current !== currentValue
	)
		return findBreakingChanges(analysis3640.previous, analysis3640.current);
	const priorFile = (
		previousValue.$defs ?? previousValue.components?.schemas
	)?.FileAccessClaimsV1?.properties?.execution?.anyOf?.find(
		(value) => value.type === "object",
	);
	const nextFile = (
		currentValue.$defs ?? currentValue.components?.schemas
	)?.FileAccessClaimsV1?.properties?.execution?.anyOf?.find(
		(value) => value.type === "object",
	);
	if (
		priorFile &&
		nextFile &&
		!priorFile.properties?.evaluation &&
		nextFile.properties?.evaluation &&
		(nextFile.required?.includes("evaluation") ||
			createHash("sha256")
				.update(JSON.stringify(nextFile.properties.evaluation))
				.digest("hex") !==
				"7a2f1d0e0e654c62461388c7eec6560d9eaea3ad61dbf5ce60a046c0f9e1d683")
	)
		return ["unapproved Eval FileAccess binding"];

	const evalFiles = normalizeEvaluationFileBinding3639(
		previousValue,
		currentValue,
	);
	if (evalFiles !== currentValue)
		return findBreakingChanges(previousValue, evalFiles);
	if (evaluationRemoval(previousValue, currentValue))
		return ["removed published Eval contract"];
	const previousExperiments = normalizeEvaluationExperiments3639(previousValue);
	const currentExperiments = normalizeEvaluationExperiments3639(currentValue);
	if (
		previousExperiments !== previousValue ||
		currentExperiments !== currentValue
	)
		return findBreakingChanges(previousExperiments, currentExperiments);
	const previousEvaluation = normalizeEvaluationData3638(previousValue);
	const currentEvaluation = normalizeEvaluationData3638(currentValue);
	if (
		previousEvaluation !== previousValue ||
		currentEvaluation !== currentValue
	)
		return findBreakingChanges(previousEvaluation, currentEvaluation);
	let previous = previousValue;
	// Compose the reviewed audit extension with earlier independently checked additions.
	const applicationActions = [
		"application.credential.issued",
		"application.credential.rotated",
		"application.credential.delivery",
		"application.credential.metadata.read",
		"application.credential.revoked",
	];
	const previousActions =
		previous.components?.schemas?.ScopedPlatformAuditActionV1?.enum ?? [];
	const currentActions =
		currentValue.components?.schemas?.ScopedPlatformAuditActionV1?.enum;
	if (
		Array.isArray(currentActions) &&
		Array.isArray(previousActions) &&
		sameValue(
			currentActions.slice(-applicationActions.length),
			applicationActions,
		) &&
		sameValue(
			previousActions.slice(-applicationActions.length),
			applicationActions,
		)
	) {
		const priorPrevious = structuredClone(previous);
		const priorCurrent = structuredClone(currentValue);
		for (const document of [priorPrevious, priorCurrent]) {
			document.components.schemas.ScopedPlatformAuditActionV1.enum =
				document.components.schemas.ScopedPlatformAuditActionV1.enum.slice(
					0,
					-applicationActions.length,
				);
			for (const name of [
				"ScopedPlatformAuditProjectionV1",
				"ScopedPlatformAuditProjectionV2",
			]) {
				const kinds =
					document.components?.schemas?.[name]?.properties?.subject?.properties
						?.kind?.enum;
				if (Array.isArray(kinds))
					document.components.schemas[
						name
					].properties.subject.properties.kind.enum = kinds.filter(
						(kind) => kind !== "application",
					);
			}
		}
		if (
			isApplicationCredentialAudit3626OpenApiAddition(
				priorPrevious,
				previous,
			) &&
			isApplicationCredentialAudit3626OpenApiAddition(
				priorCurrent,
				currentValue,
			)
		)
			return findBreakingChanges(priorPrevious, priorCurrent);
	}
	if (
		Array.isArray(currentActions) &&
		!applicationActions.some((action) => previousActions.includes(action)) &&
		applicationActions.every((action) => currentActions.includes(action))
	) {
		const priorAddition = structuredClone(currentValue);
		priorAddition.components.schemas.ScopedPlatformAuditActionV1.enum =
			currentActions.filter((action) => !applicationActions.includes(action));
		for (const name of [
			"ScopedPlatformAuditProjectionV1",
			"ScopedPlatformAuditProjectionV2",
		]) {
			const kinds =
				priorAddition.components?.schemas?.[name]?.properties?.subject
					?.properties?.kind?.enum;
			if (Array.isArray(kinds))
				priorAddition.components.schemas[
					name
				].properties.subject.properties.kind.enum = kinds.filter(
					(kind) => kind !== "application",
				);
		}
		if (
			isApplicationCredentialAudit3626OpenApiAddition(
				priorAddition,
				currentValue,
			)
		)
			return findBreakingChanges(previous, priorAddition);
	}
	let current = normalizeQueueFullErrorCodeAddition(
		previousValue,
		currentValue,
	);
	if (
		previous.openapi !== undefined &&
		(isBrowserHandoffEventV2Addition(previous, current) ||
			isBrowserSideEffectEventV2Addition(previous, current))
	)
		return [];
	const before =
		previous.components?.schemas?.ScopedPlatformAuditActionV1?.enum;
	const after = current.components?.schemas?.ScopedPlatformAuditActionV1?.enum;
	if (
		Array.isArray(before) &&
		Array.isArray(after) &&
		installationAuditActions.every(
			(action) => before.includes(action) && after.includes(action),
		)
	) {
		previous = structuredClone(previous);
		current = structuredClone(current);
		previous.components.schemas.ScopedPlatformAuditActionV1.enum =
			before.filter((action) => !installationAuditActions.includes(action));
		current.components.schemas.ScopedPlatformAuditActionV1.enum = after.filter(
			(action) => !installationAuditActions.includes(action),
		);
	}
	const changes = [];
	if (previous.openapi !== undefined) {
		if (isRuntimeNativeCapabilityV3CommandExtension(previous, current))
			return [];
		current = normalizeNativeMetadataRefusalOpenApiAddition(previous, current);
		if (stripNegotiatedCommandDiscovery(previous) === previous)
			current = stripNegotiatedCommandDiscovery(current, previous);
		previous = normalizeRuntimeConnectionAssociationOpenApiAddition(previous);
		current = normalizeRuntimeConnectionAssociationOpenApiAddition(current);
		previous = stripMultiServiceSourceOpenApiBranches(previous);
		current = stripMultiServiceSourceOpenApiBranches(current);
		current = normalizeAgentConnectionAssociationOpenApiAddition(
			previous,
			current,
		);
		current = normalizeAgentConnectionAssociationOwnerOpenApiAddition(
			previous,
			current,
		);
		current = normalizeMultiServiceResourceCapErrorCodeAddition(
			previous,
			current,
		);
		current = normalizeModelSelectionFallbackV2OpenApiAddition(
			previous,
			current,
		);
		current = normalizeBoundedQueueOpenApiAddition(previous, current);
		current = normalizeExecutionFailureProjectionOpenApiAddition(
			previous,
			current,
		);
		current = normalizeConversationTaskStatusOpenApiAddition(previous, current);
		current = normalizeConversationEventOpenApiAddition(previous, current);
		current = normalizeSandboxResultFileOpenApiAddition(previous, current);
		current = normalizeRuntimeEvidenceReadOpenApiAddition(previous, current);
		if (!hasSelectedBrowserSideEffectEventOpenApiOption(previous)) {
			const sideEffectNormalized =
				stripBrowserSideEffectOpenApiAdditions(current);
			if (!sameValue(sideEffectNormalized, current)) {
				if (sideEffectNormalized.components?.schemas?.BrowserSideEffectEventV2)
					delete sideEffectNormalized.components.schemas
						.BrowserSideEffectEventV2;
				current = sideEffectNormalized;
			}
		}
		if (!hasSelectedBrowserHandoffOpenApiOption(previous)) {
			const browserNormalized = stripBrowserHandoffOpenApiAdditions(current);
			if (previous.components?.schemas?.BrowserHandoffEventV2 === undefined)
				delete browserNormalized.components?.schemas?.BrowserHandoffEventV2;
			if (!sameValue(browserNormalized, current)) {
				if (
					isBrowserHandoffEventV2Addition(previous, current) ||
					isBrowserSideEffectEventV2Addition(previous, current)
				)
					return changes;
				current = browserNormalized;
			}
		}
		if (isA2ParallelModelConfigurationOpenApiAddition(previous, current))
			return changes;
		current = normalizeTemplateBrowserReleaseDirectoryAddition(
			previous,
			current,
		);
		if (isApplicationModelCandidates3146OpenApiAddition(previous, current)) {
			current = structuredClone(current);
			delete current.paths["/api/v2/agent-applications/model-candidates"];
			delete current.components.schemas
				.AgentApplicationModelCandidatesRequestV2;
			delete current.components.schemas
				.AgentApplicationModelCandidatesResponseV2;
		}
		if (
			isConnectionHistoricalRevocationAdministrationOpenApiAddition(
				previous,
				current,
			)
		)
			return changes;
		if (
			!sameValue(previous, current) &&
			!isAgentApplicationUseGrantOpenApiAddition(previous, current) &&
			!isAgentUserUseRevokeOpenApiAddition(previous, current) &&
			!isAgentUserUseGrantOpenApiAddition(previous, current) &&
			!isAgentUserManageGrantOpenApiAddition(previous, current) &&
			!isAgentApiManagementOpenApiAddition(previous, current) &&
			!isAgentApiStateFailureReasonOpenApiAddition(previous, current) &&
			!isAgentApiCreationOpenApiAddition(previous, current) &&
			!isConnectionCapabilityOpenApiAddition(previous, current) &&
			!isKnownCredentialAuditSubjectAddition(previous, current) &&
			!isPersonalCredentialNarrowOpenApiAddition(previous, current) &&
			!isPersonalCredentialListOpenApiAddition(previous, current) &&
			!isModelSelectionFallbackOpenApiAddition(previous, current) &&
			!isAgentSummaryOpenApiAddition(previous, current) &&
			!isRuntimeStatusRecoveryOpenApiAddition(previous, current) &&
			!isRuntimeStatusBusyOutcomeOpenApiAddition(previous, current) &&
			!isRuntimeCheckpointRecoveryOpenApiAddition(previous, current) &&
			!isRuntimeCheckpointWriteOpenApiAddition(previous, current) &&
			!isRuntimeSessionBlockedOpenApiAddition(previous, current) &&
			!isRuntimeFileInputRejectedOpenApiAddition(previous, current) &&
			!isRuntimeTurnNotSubmittedOpenApiAddition(previous, current) &&
			!isRuntimeSkillCapabilityOpenApiAddition(previous, current) &&
			!isRuntimeSkillHostReadOpenApiAddition(previous, current) &&
			!isRuntimeSkillReadGrantCommandOpenApiAddition(previous, current) &&
			!isRetiredCoreEndpointRemoval(previous, current) &&
			!isRuntimeBrowserEvidenceOpenApiAddition(previous, current) &&
			!isBrowserReleaseReadinessAddition(previous, current) &&
			!isRuntimeBrowserOperationFactOpenApiAddition(previous, current) &&
			!isLocalToolBoundaryOpenApiAddition(previous, current) &&
			!isRuntimeBrowserWorkloadIdentityOpenApiAddition(previous, current) &&
			!isPilotBrowserProjectionOpenApiAddition(previous, current) &&
			!isApplicationProjectionLifecycleFieldsOpenApiAddition(
				previous,
				current,
			) &&
			!isBrowserCommandOpenApiAddition(previous, current) &&
			!isNativeRefusalHeaderAddition(previous, current) &&
			!isRuntimeOriginalBindingV3OpenApiAddition(previous, current) &&
			!isRuntimeNativeCapabilityV3OpenApiAddition(previous, current) &&
			!isApplicationRegistrationV2OpenApiAddition(previous, current) &&
			!isAgentLifecycleAcceptedResponseOpenApiAddition(previous, current) &&
			!isOwnApplicationMetadataV2OpenApiAddition(previous, current) &&
			!isApplicationAvailabilityV2OpenApiAddition(previous, current) &&
			!isApplicationMaterialGrantV2OpenApiAddition(previous, current) &&
			!isApplicationCredentialIssuerV2OpenApiAddition(previous, current) &&
			!isApplicationCredentialGovernanceV2OpenApiAddition(previous, current) &&
			!isOwnApplicationDisableV2OpenApiAddition(previous, current) &&
			!isAgentLifecycleV2OpenApiAddition(previous, current) &&
			!isCustomManifestLifecycleCommandOpenApiAddition(previous, current) &&
			!isDeploymentConfigurationV2OpenApiAddition(previous, current) &&
			!isTemplateBrowserReleaseDirectoryAddition(previous, current) &&
			!isMultiServiceResourceProfileOpenApiAddition(previous, current) &&
			!isTemplateReadinessV2OpenApiAddition(previous, current) &&
			!isAgentOwnerScopeOpenApiAddition(previous, current) &&
			!isAdministratorAgentReadV2OpenApiAddition(previous, current) &&
			!isPersonalApiCredentialV2OpenApiAddition(previous, current) &&
			!isPersonalApiAgentReadV2OpenApiAddition(previous, current) &&
			!isPersonalApiIdentityReadAddition(previous, current) &&
			!isPersonalApiAgentReadAuditOpenApiAddition(previous, current) &&
			!isPersonalRelayKeyAuditOpenApiAddition(previous, current) &&
			!isPersonalRelayKeyV2OpenApiAddition(previous, current) &&
			!isAgentDefaultRelayClearOpenApiAddition(previous, current) &&
			!isAgentDefaultRelayKeyV2OpenApiAddition(previous, current) &&
			!isApplicationDefaultRelayKeyV2OpenApiAddition(previous, current) &&
			!isKeylessModelReplacementOpenApiAddition(previous, current) &&
			!isSavedKeyCandidateOpenApiAddition(previous, current) &&
			!isModelDisplayCandidatesOpenApiAddition(previous, current) &&
			!isAgentDefaultRelayKeyInputOpenApiAddition(previous, current) &&
			!isTaskHttpV1OpenApiAddition(previous, current) &&
			!isTaskHttpV1SseOpenApiAddition(previous, current) &&
			!isConversationFactsV2OpenApiAddition(previous, current) &&
			!isConversationEventWindowOpenApiAddition(previous, current) &&
			!isConversationSseV2NotFoundAddition(previous, current) &&
			!isConversationSessionAvailabilityOpenApiAddition(previous, current) &&
			!isConversationSessionUpdatingOpenApiAddition(previous, current) &&
			!isRecentPersonalConversationsV2OpenApiAddition(previous, current) &&
			!isRecentUnavailableAgentsOpenApiAddition(previous, current) &&
			!isSkillHubReadOpenApiAddition(previous, current) &&
			!isSkillHubInstallationOpenApiAddition(previous, current) &&
			!isSkillHubPublicationOpenApiAddition(previous, current) &&
			!isSkillHubReviewQueueOpenApiAddition(previous, current) &&
			!isSkillHubReviewContentOpenApiAddition(previous, current) &&
			!isSkillHubVersionDetailOpenApiAddition(previous, current) &&
			!isSkillHubInstallationListOpenApiAddition(previous, current) &&
			!isAgentDetailOwnerStatusOpenApiAddition(previous, current) &&
			!isAdministratorAgentDetailOpenApiAddition(previous, current) &&
			!isAgentCreationFailureOpenApiAddition(previous, current) &&
			!isSkillHubProjectContentOpenApiAddition(previous, current) &&
			!isSkillHubProjectAndImportOpenApiAddition(previous, current) &&
			!isSkillHubProjectOpenApiAddition(previous, current) &&
			!isSkillHubImportOpenApiAddition(previous, current) &&
			!isSkillHubAgentBindingOpenApiAddition(previous, current) &&
			!isSkillHubAgentCurrentVersionOpenApiAddition(previous, current) &&
			!isNativeMetadataAndCapabilityOpenApiAddition(previous, current) &&
			!isNativeMetadataProjectionV2OpenApiAddition(previous, current) &&
			!isNativeMetadataOpenApiAddition(previous, current) &&
			!isNativeCapabilityInvocationOpenApiAddition(previous, current) &&
			!isWecomReceiptOpenApiAddition(previous, current) &&
			!isWecomNewConversationReceiptOpenApiAddition(previous, current) &&
			!isWecomMediaRejectedReceiptOpenApiAddition(previous, current) &&
			!isWecomQrAuthorizationOpenApiAddition(previous, current) &&
			!isWecomBotQrAvailabilityOpenApiAddition(previous, current) &&
			!isDirectorySearchV2OpenApiAddition(previous, current) &&
			!isApplicationModelCandidates3146OpenApiAddition(previous, current) &&
			!isAgentDefaultPayerPreviewKeyOpenApiAddition(previous, current) &&
			!isDashboardAccessV1Addition(previous, current) &&
			!isDashboardUrlHeaderV1Addition(previous, current) &&
			!isObservabilityStatusV1OpenApiAddition(previous, current) &&
			!isWecomApplicationOpenApiAddition(previous, current) &&
			!isScopedAuditOpenApiAddition(previous, current) &&
			!isScopedAuditDisplayNameV2OpenApiAddition(previous, current) &&
			!isSkillHubAuditActionOpenApiAddition(previous, current) &&
			!isConnectionInstallationOpenApiAddition(previous, current) &&
			!isConnectionCapabilityWebPathAddition(previous, current) &&
			!isPlatformUserDisableOpenApiAddition(previous, current) &&
			!isConnectionInstallationAuthorizationUrlAddition(previous, current) &&
			!isAgentCreationAuditActionOpenApiAddition(previous, current) &&
			!isAdminAuditActionsRegistration2879OpenApiAddition(previous, current) &&
			!isWecomAuditActionsRegistration3258OpenApiAddition(previous, current) &&
			!isApplicationCredentialAudit3626OpenApiAddition(previous, current) &&
			!isScopedAuditCredentialSecurityAddition(previous, current) &&
			!isRuntimeFileExchangeOpenApiAddition(previous, current) &&
			!isRuntimeFileExchangeV2OpenApiAddition(previous, current) &&
			!isWorkspaceCheckpointFileOpenApiAddition(previous, current) &&
			!isFileAuthorityOpenApiAddition(previous, current) &&
			!isCustomAgentModelSelectionOpenApiAddition(previous, current) &&
			!isRuntimeOperationIdentityOpenApiAddition(previous, current) &&
			!isRuntimeBrowserHandoffOpenApiAddition(previous, current) &&
			!isRuntimeBrowserSideEffectOpenApiAddition(previous, current) &&
			!isCustomAgentModelProjectionOpenApiAddition(previous, current) &&
			!isStandardTemplateReleaseCompatibilityOpenApiAddition(
				previous,
				current,
			) &&
			!isFileLimitDeclarationOpenApiAddition(previous, current) &&
			!isNativeCapabilityInvocationV2OpenApiAddition(previous, current) &&
			!isNativeCapabilityInvocationV3OpenApiAddition(previous, current) &&
			!isAgentManagementRevisionOpenApiAddition(previous, current)
		) {
			changes.push("changed OpenAPI contract");
		}
		return changes.sort();
	}
	const previousSchemas = previous.$defs ?? previous.components?.schemas ?? {};
	let normalized = normalizeRuntimeNativeCapabilityV3CommandJsonSchemaAddition(
		previous,
		normalizeApplicationProjectionLifecycleFieldsJsonSchemaAddition(
			previous,
			normalizeRuntimeSkillHostReadJsonSchemaAddition(
				previous,
				normalizeSkillPackageObjectVersions(previous, current, changes),
			),
		),
	);
	const currentSchemas =
		normalized.$defs ?? normalized.components?.schemas ?? {};
	if (!hasSelectedBrowserSideEffectEventJsonSchemaAddition(previous)) {
		const sideEffectNormalized =
			stripBrowserSideEffectJsonSchemaAdditions(normalized);
		const sideEffectSchemas =
			sideEffectNormalized.$defs ??
			sideEffectNormalized.components?.schemas ??
			{};
		if (sideEffectSchemas.BrowserSideEffectEventV2 !== undefined)
			delete sideEffectSchemas.BrowserSideEffectEventV2;
		normalized = sideEffectNormalized;
	}
	if (isBrowserSideEffectEventV2JsonSchemaAddition(previous, normalized))
		return [];
	for (const [name, schema] of Object.entries(previousSchemas)) {
		const currentSchema = currentSchemas[name];
		if (currentSchema === undefined) {
			changes.push(`removed schema $defs.${name}`);
			continue;
		}
		compareSchema(schema, currentSchema, `$defs.${name}`, changes);
	}
	return changes.sort();
}

async function readJson(path) {
	return JSON.parse(await readFile(path, "utf8"));
}

const gitOptions = { cwd: repositoryRoot, encoding: "utf8" };

function resolveMergeBase() {
	const baseRef = process.env.GITHUB_BASE_REF
		? `origin/${process.env.GITHUB_BASE_REF}`
		: "origin/main";
	return execFileSync(
		"git",
		["merge-base", "HEAD", baseRef],
		gitOptions,
	).trim();
}

function listMergeBaseArtifacts(mergeBase) {
	const tree = execFileSync(
		"git",
		[
			"ls-tree",
			"--full-tree",
			"-rz",
			mergeBase,
			"--",
			...artifactRelativePaths,
		],
		gitOptions,
	);
	return new Map(
		tree
			.split("\0")
			.filter(Boolean)
			.map((entry) => {
				const [metadata, path] = entry.split("\t");
				const [, type, objectId] = metadata.split(" ");
				if (type !== "blob" || !objectId || !path)
					throw new Error(`Invalid merge-base contract artifact: ${entry}`);
				return [path, objectId];
			}),
	);
}

function missingContractBlobs(objects) {
	if (objects.length === 0) return [];
	const checked = execFileSync(
		"git",
		["cat-file", "--batch-check=%(objectname) %(objecttype)"],
		{
			...gitOptions,
			env: { ...process.env, GIT_NO_LAZY_FETCH: "1" },
			input: `${objects.join("\n")}\n`,
		},
	)
		.trimEnd()
		.split("\n");
	return objects.filter((objectId, index) => {
		if (checked[index] === `${objectId} missing`) return true;
		if (checked[index] !== `${objectId} blob`)
			throw new Error(`Unexpected merge-base contract object: ${objectId}`);
		return false;
	});
}

function prepareMergeBaseArtifacts() {
	const mergeBase = resolveMergeBase();
	const objects = [...new Set(listMergeBaseArtifacts(mergeBase).values())];
	const missing = missingContractBlobs(objects);
	if (missing.length > 0) {
		// Fetch the exact blob IDs without commit reachability negotiation, as promisor fetch does.
		execFileSync(
			"git",
			[
				"-c",
				"fetch.negotiationAlgorithm=noop",
				"fetch",
				"--quiet",
				"--no-tags",
				"--no-write-fetch-head",
				"--no-recurse-submodules",
				"--filter=blob:none",
				"--stdin",
				"origin",
			],
			{ ...gitOptions, input: `${missing.join("\n")}\n` },
		);
		if (missingContractBlobs(missing).length > 0)
			throw new Error(
				`Merge-base contract artifacts remain missing: ${mergeBase}`,
			);
	}
	process.stdout.write(
		`Prepared merge-base contract artifacts at ${mergeBase} (${missing.length} missing blobs fetched)\n`,
	);
}

async function readPublishedComparisons() {
	const mergeBase = resolveMergeBase();
	const published = listMergeBaseArtifacts(mergeBase);
	return Promise.all(
		artifactRelativePaths.map(async (artifactRelativePath) => ({
			label: artifactRelativePath,
			previous: published.has(artifactRelativePath)
				? JSON.parse(
						execFileSync(
							"git",
							["show", `${mergeBase}:${artifactRelativePath}`],
							{
								...gitOptions,
								maxBuffer: gitArtifactMaxBufferBytes,
							},
						),
					)
				: undefined,
			current: await readJson(resolve(repositoryRoot, artifactRelativePath)),
		})),
	);
}

async function main(rawArguments) {
	if (rawArguments.length === 1 && rawArguments[0] === "--prepare-merge-base") {
		prepareMergeBaseArtifacts();
		return;
	}

	const arguments_ = parseArguments(rawArguments);
	if (
		(arguments_.previous === undefined) !==
		(arguments_.current === undefined)
	) {
		throw new Error(usage);
	}
	const comparisons = arguments_.previous
		? [
				{
					label: "fixture",
					previous: await readJson(resolve(arguments_.previous)),
					current: await readJson(resolve(arguments_.current)),
				},
			]
		: await readPublishedComparisons();
	const failures = comparisons.flatMap(({ label, previous, current }) =>
		previous
			? findBreakingChanges(previous, current).map(
					(change) => `${label}: ${change}`,
				)
			: [],
	);
	if (failures.length > 0) {
		process.stderr.write(
			`Contract compatibility check failed:\n${failures.map((change) => `- ${change}`).join("\n")}\n`,
		);
		process.exitCode = 1;
	}
}

await main(process.argv.slice(2));
