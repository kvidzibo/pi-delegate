import { CARD_STATE_TYPE } from "../../delegate/cards.ts";

/** Children always run in the background: observe the terminal card state the extension records for each job. */
export function trackFinished<T extends object>(api: T) {
	const seen = new Map<string, any>(), waiting = new Map<string, Array<(details: any) => void>>();
	const tracked = { ...api, appendEntry: (type: string, data: any) => {
		(api as { appendEntry?: Function }).appendEntry?.(type, data);
		if (type !== CARD_STATE_TYPE || typeof data?.jobId !== "string") return;
		seen.set(data.jobId, data);
		for (const resolve of waiting.get(data.jobId) ?? []) resolve(data);
		waiting.delete(data.jobId);
	} };
	/** Terminal details of a job, as recorded for its origin row. */
	const finished = (jobId: string): Promise<any> => seen.has(jobId) ? Promise.resolve(seen.get(jobId))
		: new Promise(resolve => waiting.set(jobId, [...(waiting.get(jobId) ?? []), resolve]));
	return { api: tracked, finished };
}
