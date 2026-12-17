/**
 * Version stamp of the in-page kernel's op vocabulary, shared by the persistent
 * content script (which installs the kernel) and the driver (which dispatches
 * to it). Bump when `Op`/`OpResult` shape or kernel behavior changes in a way
 * that older resident kernels would mishandle: the trampoline then treats the
 * stale kernel as absent and re-injects the fresh one.
 *
 * Exists as its own runtime module because `lib/ops.ts` is types-only by the
 * kernel's serialization rules.
 *
 * 4: `get_value` (read one form control's live value) joined the vocabulary. A
 *    kernel from build 3 still resident in a frame — an extension reload with
 *    no navigation since — has no branch for it, so without this bump the op
 *    would fall through to whatever the old kernel does with an unknown action.
 * 5: element selectors given to `count_elements` / `element_selector_at` resolve
 *    XPath as well as CSS (Automa element loops). A kernel from build 4 would
 *    report 0 matches for an XPath selector and the loop would run 0 times.
 * 6: the batched form ops joined the vocabulary — `form_fields` (list every
 *    fillable control), `fill_form` (write a whole form in one injection) and
 *    `verify_fields` (read the batch back). A build-5 kernel has no branch for
 *    them and would answer an unknown action with its generic failure.
 * 7: `progress_signature` (result-based progress digest) joined the vocabulary.
 *    A build-6 kernel has no branch for it, and the no-progress detector would
 *    read "unknown action" as an unreadable page on every round.
 * 8: the `actionability` probe reports `animating` (a running geometry
 *    animation on the element's own chain). A build-7 kernel answers without
 *    the field, and the driver would read "no animation" for an element that
 *    is mid-transition — the stability sampling exists precisely for that.
 * 9: `readiness_probe` (one-shot count + actionability facts for the element
 *    before-wait) joined the vocabulary. A build-8 kernel has no branch for
 *    it and answers an unknown action — the readiness gate would then read
 *    "element absent" forever, and every strict-mode step would time out
 *    waiting for an element that was on the page the whole time.
 * 10: CSS resolvers understand a trailing Playwright-style `:has-text("…")`
 *    text qualifier (the picker's "Include innerText" option). A build-9
 *    kernel hands it to `querySelectorAll`, which throws on the unknown
 *    pseudo — every probe and action would report the selector matching
 *    nothing, and the step would fail on an element that is on the page.
 *
 * @module inpage/kernel-version
 */

export const KERNEL_VERSION = 10
