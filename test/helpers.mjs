import { createRequire } from "node:module";

// Anchored at test/, so `require("../src/pkjs/...")` resolves identically
// in every test file without the boilerplate.
export const require = createRequire(import.meta.url);

export function setClaySettings(values) {
	localStorage.setItem("clay-settings", JSON.stringify(values));
}

// Snapshot whole module objects (usually at module load, before any test
// stubs them) and restore them wholesale in afterEach. Replaces the
// hand-maintained `originals` lists that drifted whenever a stub changed.
export function snapshot(...objects) {
	const saved = objects.map(obj => [obj, Object.assign({}, obj)]);
	return function restore() {
		for (const [obj, props] of saved) {
			for (const key of Object.keys(obj)) {
				if (!(key in props))
					delete obj[key];
			}
			Object.assign(obj, props);
		}
	};
}

const stubRestores = [];

// Assign stub properties now and restore them with restoreStubs() (call
// it from afterEach). Successive stubs of the same property unwind LIFO
// back to the pre-stub value.
export function stub(obj, props) {
	const saved = {};
	for (const key of Object.keys(props))
		saved[key] = obj[key];
	Object.assign(obj, props);
	const restore = () => Object.assign(obj, saved);
	stubRestores.push(restore);
	return restore;
}

export function restoreStubs() {
	while (stubRestores.length)
		stubRestores.pop()();
}

// engine.runTurn as a promise, minus the repeated done-callback wiring.
export function turn(engine, opts) {
	return new Promise(resolve => engine.runTurn(Object.assign({}, opts, {
		done: (error, text) => resolve({ error, text }),
	})));
}
