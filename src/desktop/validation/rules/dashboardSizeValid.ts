import type { Document as XmldomDocument } from '@xmldom/xmldom';

import {
  dashboardSizeElements,
  dashboardSizeRequirement,
  dashboardSizeXpath,
  describeDashboardSize,
  isDashboardSizeValid,
  readDashboardSize,
  repairDashboardSize,
  unknownSizingModeNote,
} from '../dashboardSize.js';
import type { ValidationIssue, ValidationRule } from '../types.js';
import { parseXml } from './parseXml.js';

export const DASHBOARD_SIZE_VALID_RULE_ID = 'dashboard-size-valid';

// Warning, not error: the apply paths repair the size, so this only reports it before apply.
export const dashboardSizeValidRule: ValidationRule = {
  id: DASHBOARD_SIZE_VALID_RULE_ID,
  description:
    'Reports dashboard and storyboard <size> elements that Desktop rejects with error 6A063CF5 when the size panel refreshes.',
  contexts: ['dashboard', 'workbook'],

  validate(xml: string): ValidationIssue[] {
    const doc = parseXml(xml);
    if (!doc) return [];

    return dashboardSizeElements(doc as unknown as XmldomDocument).flatMap(
      ({ dashboard, size: element, label }) => {
        const size = readDashboardSize(element);
        if (size === undefined || isDashboardSizeValid(size)) return [];
        const repaired = repairDashboardSize(size);
        return [
          {
            ruleId: DASHBOARD_SIZE_VALID_RULE_ID,
            severity: 'warning',
            message:
              `${label} has an invalid size ${describeDashboardSize(size)}: ${dashboardSizeRequirement(size)}.${unknownSizingModeNote(element)} ` +
              'Desktop raises error 6A063CF5 when its size panel refreshes. ' +
              (repaired
                ? `Applying repairs it to ${describeDashboardSize(repaired)}.`
                : 'Applying cannot repair it automatically.'),
            xpath: dashboardSizeXpath(dashboard),
            ...(repaired && { suggestion: `Use ${describeDashboardSize(repaired)}.` }),
          },
        ];
      },
    );
  },
};
