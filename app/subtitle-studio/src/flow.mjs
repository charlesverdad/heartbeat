// The Workflow that runs one server stage (0.6, thin runner): resolving's AI part, translating,
// building's first part. Each step.do is retried and its result kept by Cloudflare; the stage itself
// is plain code in src/server/engine.mjs, which the tests run without a Workflow.
import { WorkflowEntrypoint } from 'cloudflare:workers';
import { runStage } from './server/engine.mjs';

export class StageFlow extends WorkflowEntrypoint {
	async run(event, step) {
		return runStage(this.env, event.payload, step);
	}
}
