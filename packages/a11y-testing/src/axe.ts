// The old name of @davidvornholt/browser-testing, kept until every app has
// moved its accessibility suite to a browser suite.
import {
  type AccessibilityViolation as BrowserAccessibilityViolation,
  scanWcag22AaViolations as scanPage,
} from '@davidvornholt/browser-testing/axe';

export type AccessibilityViolation = BrowserAccessibilityViolation;

export const scanWcag22AaViolations: typeof scanPage = (page) => scanPage(page);
