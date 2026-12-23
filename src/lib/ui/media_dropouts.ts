/**
 * Counting the gaps in a mic's input, for `MediaMic`.
 *
 * @module
 */

/** A run of exact zeros this long, amid signal, is a gap in the input. */
export const MEDIA_DROPOUT_MIN_SAMPLES = 96;

/** Counts the gaps in one stream, read a frame at a time, a gap that spans frames once. */
export class MediaDropoutScan {
	/** The zeros in a row up to the last sample scanned. */
	#run = 0;
	/** Whether the gap `#run` is in was counted, or no sample but zeros has come yet, which is no gap. */
	#counted = true;

	/**
	 * Scan the next frame. Call it for every frame, unheard ones too, so a run
	 * carries over.
	 *
	 * @param samples - the latest samples, oldest first
	 * @param fresh - how many at the end are new since the last frame, at most all of them
	 * @param heard - whether `samples` has signal; a gap isn't counted in a frame without
	 * @returns how many gaps to add to the count
	 */
	scan(samples: Float32Array, fresh: number, heard: boolean): number {
		let gaps = 0;
		for (let i = samples.length - fresh; i < samples.length; i++) {
			if (samples[i] === 0) {
				this.#run++;
				if (heard && !this.#counted && this.#run >= MEDIA_DROPOUT_MIN_SAMPLES) {
					this.#counted = true;
					gaps++;
				}
			} else {
				this.#run = 0;
				this.#counted = false;
			}
		}
		return gaps;
	}
}
