import { describe, expect, it } from 'vitest';
import { buildCreateAction } from '../schema/domain-commands';

const SOURCE_ID = '11111111-1111-4111-8111-111111111111';

describe('CreateAction trusted experience provenance', () => {
  it('keeps renderer input strict: a caller cannot inject an authority backlink', () => {
    expect(() => buildCreateAction({ title: '下一步', why_ref_ids: [SOURCE_ID] })).toThrow();
  });

  it('persists a live source verified by the main process in the existing why_ref_ids closure', () => {
    const { object, event } = buildCreateAction(
      { title: '用旧经验开始下一步' },
      { sourceActionRef: SOURCE_ID },
    );
    expect(object).toMatchObject({ type: 'action', why_ref_ids: [SOURCE_ID] });
    expect(event.payload.object).toMatchObject({ id: object.id, why_ref_ids: [SOURCE_ID] });
  });

  it('leaves ordinary actions and explicitly detached drafts without a backlink', () => {
    expect(buildCreateAction({ title: '普通行动' }).object).toMatchObject({ why_ref_ids: [] });
    expect(buildCreateAction({ title: '独立行动' }, { sourceActionRef: null }).object)
      .toMatchObject({ why_ref_ids: [] });
  });
});
