import { blockingValidationIssues, runValidation } from '../registry.js';
import { DASHBOARD_SIZE_VALID_RULE_ID, dashboardSizeValidRule } from './dashboardSizeValid.js';

function dashboard(sizeXml: string, extra = ''): string {
  return `<dashboard name='Overview'>${sizeXml}<zones/>${extra}</dashboard>`;
}

describe('dashboardSizeValidRule', () => {
  it('warns about the reported vscroll tuple and names the repair', () => {
    const issues = dashboardSizeValidRule.validate(
      dashboard("<size maxwidth='1400' minheight='2400' minwidth='1400' sizing-mode='vscroll'/>"),
    );

    expect(issues).toEqual([
      {
        ruleId: DASHBOARD_SIZE_VALID_RULE_ID,
        severity: 'warning',
        message:
          'Dashboard "Overview" has an invalid size <size minwidth="1400" maxwidth="1400" minheight="2400" sizing-mode="vscroll"/>: ' +
          'sizing-mode="vscroll" needs minheight == maxheight > 0 and no width bounds (the width follows the window). ' +
          'Desktop raises error 6A063CF5 when its size panel refreshes. ' +
          'Applying repairs it to <size minheight="2400" maxheight="2400" sizing-mode="vscroll"/>.',
        xpath: '//dashboard[@name="Overview"]/size',
        suggestion: 'Use <size minheight="2400" maxheight="2400" sizing-mode="vscroll"/>.',
      },
    ]);
  });

  it('warns about the eval vscroll tuple in a workbook', () => {
    const issues = dashboardSizeValidRule.validate(
      `<workbook><dashboards>${dashboard("<size minheight='800' minwidth='1000' sizing-mode='vscroll'/>")}</dashboards></workbook>`,
    );

    expect(issues).toHaveLength(1);
    expect(issues[0]?.suggestion).toBe(
      'Use <size minheight="800" maxheight="800" sizing-mode="vscroll"/>.',
    );
  });

  it.each([
    "<size minheight='800' maxheight='800' sizing-mode='vscroll'/>",
    "<size minwidth='1000' maxwidth='1000' minheight='800' maxheight='800' sizing-mode='fixed'/>",
    "<size sizing-mode='automatic'/>",
    "<size minheight='tall' sizing-mode='vscroll'/>",
    "<size minheight='800' minwidth='1000' sizing-mode='auto'/>",
    '',
  ])('accepts %s', (sizeXml) => {
    expect(dashboardSizeValidRule.validate(dashboard(sizeXml))).toEqual([]);
  });

  it('warns about an invalid size whose unknown sizing mode Desktop reads as unspecified', () => {
    const issues = dashboardSizeValidRule.validate(
      dashboard("<size minheight='800' sizing-mode='auto'/>"),
    );

    expect(issues).toHaveLength(1);
    expect(issues[0]?.message).toContain(
      'Desktop reads the unknown sizing-mode="auto" as unspecified and infers the mode from the bounds.',
    );
  });

  it('quotes a dashboard name with double quotes in a valid XPath', () => {
    const issues = dashboardSizeValidRule.validate(
      "<dashboard name='Sales \"Q1\"'><size minheight='800' minwidth='1000' sizing-mode='vscroll'/><zones/></dashboard>",
    );

    expect(issues[0]?.xpath).toBe('//dashboard[@name=\'Sales "Q1"\']/size');
  });

  it('ignores device layout sizes', () => {
    const phone =
      "<devicelayouts><devicelayout name='Phone'><size minheight='700'/></devicelayout></devicelayouts>";

    expect(
      dashboardSizeValidRule.validate(
        dashboard("<size minheight='800' maxheight='800' sizing-mode='vscroll'/>", phone),
      ),
    ).toEqual([]);
  });

  it('returns nothing for malformed XML', () => {
    expect(dashboardSizeValidRule.validate("<dashboard name='D'><size")).toEqual([]);
  });

  it.each(['dashboard', 'workbook'] as const)(
    'runs in the %s context without blocking apply',
    (context) => {
      const xml = dashboard("<size minheight='800' minwidth='1000' sizing-mode='vscroll'/>");
      const wrapped =
        context === 'workbook' ? `<workbook><dashboards>${xml}</dashboards></workbook>` : xml;

      const { issues } = runValidation(wrapped, context);

      expect(issues.map(({ ruleId }) => ruleId)).toContain(DASHBOARD_SIZE_VALID_RULE_ID);
      expect(
        blockingValidationIssues(issues).filter(
          ({ ruleId }) => ruleId === DASHBOARD_SIZE_VALID_RULE_ID,
        ),
      ).toEqual([]);
    },
  );
});
