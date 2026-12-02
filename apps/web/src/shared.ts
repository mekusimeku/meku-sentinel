/**
 * The first-paint ABI: the ONLY way lazy code reaches code that lives in app.js.
 *
 * app.js is one unsplit bundle (src/app.ts), loaded by index.html with <script type=module integrity>.
 * The lazy modules (views/assessment, views/watch, views/lab, views/developers, verify) import the
 * runtime values they need from this module; for them the build rewrites it to `./app.js`, which the
 * browser already holds in its module map as the SRI-verified copy, so it is never fetched again and
 * every screen shares one instance of each module (one ApiFailure class, one live region, one loader).
 * The build fails if a lazy file bundles its own copy of any module that is in app.js
 * (apps/web/build.mjs). Type-only imports may still name the original modules.
 */
export { ApiFailure } from './api';
export { bindAssessment, bindCurrentReceipt, bindWatch, normalize, sameIntent } from './bind';
export { PIN, runConsumer } from './context';
export { extLink, h, prefersReducedMotion, safeExternalUrl } from './dom';
export { canonDecimal, fmtAge, fmtCountdown, fmtDuration, fmtFactValue, fmtTime, fmtUsd, fmtUtc, safeText, shortHash } from './format';
export { readKeySet, readReceipt, readReceiptStatus, readWatchEvent } from './guards';
export { announce, button, copyButton, copyable, errorBox, fromTemplate, kv, label, mono, notice, num, sectionHead, setBusy, tag } from './ui';
export { intentForm } from './views/intentForm';
export { POLICY_ID, base64UrlDecode, canonicalize, intentHash, parseRfc3339, randomId, toRfc3339, utf8 } from '@sentinel/contracts';
