/**
 * RPC calls a test answers by hand, for what a state class does while one is
 * on its way.
 *
 * @module
 */

import type { ThrowingApi } from '@fuzdev/fuz_app/actions/rpc_client.ts';

import type { FrontendActionsApi } from '#lib/action_metatypes.ts';

type Api = ThrowingApi<FrontendActionsApi>;
type Output<M extends keyof Api> = Awaited<ReturnType<Api[M]>>;

/** A call on its way, until the test answers or fails it. */
export interface HeldCall<M extends keyof Api, TAnswer extends Array<any> = [output: Output<M>]> {
	method: M;
	input: Parameters<Api[M]>[0];
	signal: AbortSignal | undefined;
	answer: (...answer: TAnswer) => void;
	fail: (error: unknown) => void;
}

/**
 * Holds every call of `methods`, which go in the test's `create_stub_api`.
 * Methods held together must answer the same output: `answer` takes any of theirs.
 *
 * @param to_output - builds the output from what the test passes `answer`,
 *   which is the output itself by default
 * @returns `calls`, of every method in call order, and `methods`, the stubs
 */
export const hold_calls = <M extends keyof Api, TAnswer extends Array<any> = [output: Output<M>]>(
	methods: ReadonlyArray<M>,
	to_output: (...answer: TAnswer) => Output<M> = (...[output]) => output
): { calls: Array<HeldCall<M, TAnswer>>; methods: Pick<Api, M> } => {
	const calls: Array<HeldCall<M, TAnswer>> = [];
	const hold =
		(method: M) =>
		(input: Parameters<Api[M]>[0], options?: { signal?: AbortSignal }): Promise<Output<M>> =>
			new Promise((resolve, reject) => {
				calls.push({
					method,
					input,
					signal: options?.signal,
					answer: (...answer) => resolve(to_output(...answer)),
					fail: reject
				});
			});
	return {
		calls,
		methods: Object.fromEntries(methods.map((m) => [m, hold(m)])) as Pick<Api, M>
	};
};
