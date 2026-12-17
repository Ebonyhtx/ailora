import { Tabs as BaseTabs } from '@base-ui/react/tabs';
import { DownloadSimple as Download, FileText } from '@phosphor-icons/react';
import type { CopyBundle } from '../lib/i18n.js';
import type { LibraryItemRecord, OfficePreviewPayload } from '../lib/types.js';

export type OfficePreviewKind = 'spreadsheet' | 'slides' | 'document' | 'binary';

export interface CollectionOfficePreviewProps {
  readonly activeItem: LibraryItemRecord;
  readonly activeItemKind: OfficePreviewKind;
  readonly isEn: boolean;
  readonly copy: CopyBundle;
  readonly officePreview: OfficePreviewPayload | null;
  readonly officePreviewLoading: boolean;
  readonly activeSheetIdx: number;
  readonly onActiveSheetIdxChange: (index: number) => void;
}

export function CollectionOfficePreview({
  activeItem,
  activeItemKind,
  isEn,
  copy,
  officePreview,
  officePreviewLoading,
  activeSheetIdx,
  onActiveSheetIdxChange,
}: CollectionOfficePreviewProps) {
  if (activeItemKind === 'spreadsheet') {
    return (
      /* Rich Spreadsheet / CSV Semantic Data Table Viewer */
      <div className="collection-doc-sheet rounded-[22px] p-5 sm:p-6 space-y-4">
        {officePreviewLoading ? (
          <div className="py-12 text-center text-xs" style={{ color: 'var(--ailora-text-muted)' }}>
            {isEn ? 'Reading spreadsheet…' : '正在解析表格内容…'}
          </div>
        ) : officePreview?.kind === 'table' && officePreview.sheets.length > 0 ? (
          <>
            {officePreview.sheets.length > 1 ? (
              <BaseTabs.Root
                value={String(activeSheetIdx)}
                onValueChange={(value) => {
                  const next = Number(value);
                  if (Number.isInteger(next)) onActiveSheetIdxChange(next);
                }}
              >
                <BaseTabs.List
                  aria-label={copy.sheetsTablistLabel}
                  className="flex flex-wrap gap-1.5"
                >
                  {officePreview.sheets.map((s, sIdx) => (
                    <BaseTabs.Tab
                      key={`${s.name}-${sIdx}`}
                      value={String(sIdx)}
                      id={`sheet-tab-${sIdx}`}
                      aria-controls={`sheet-panel-${sIdx}`}
                      className="rounded-full px-3 py-1 text-xs cursor-pointer"
                      style={{
                        background:
                          activeSheetIdx === sIdx
                            ? 'var(--ailora-accent-seal)'
                            : 'var(--ailora-surface-subtle)',
                        color:
                          activeSheetIdx === sIdx
                            ? 'var(--ailora-accent-seal-ink)'
                            : 'var(--ailora-text-secondary)',
                        border: '0',
                      }}
                    >
                      {s.name}
                    </BaseTabs.Tab>
                  ))}
                </BaseTabs.List>
              </BaseTabs.Root>
            ) : null}
            {officePreview.sheets.length > 1
              ? officePreview.sheets.map((s, idx) =>
                  idx === activeSheetIdx ? null : (
                    <div
                      key={`${s.name}-sheet-panel-${idx}`}
                      id={`sheet-panel-${idx}`}
                      role="tabpanel"
                      aria-labelledby={`sheet-tab-${idx}`}
                      hidden
                    />
                  ),
                )
              : null}
            {(() => {
              const sheet = officePreview.sheets[activeSheetIdx] ?? officePreview.sheets[0]!;
              const multiSheets = officePreview.sheets.length > 1;
              return (
                <div
                  role={multiSheets ? 'tabpanel' : undefined}
                  id={multiSheets ? `sheet-panel-${activeSheetIdx}` : undefined}
                  aria-labelledby={multiSheets ? `sheet-tab-${activeSheetIdx}` : undefined}
                  className="space-y-4"
                >
                  <div
                    className="ailora-table-wrapper"
                    role="region"
                    tabIndex={0}
                    aria-label={`${activeItem.title} - ${sheet.name}`}
                  >
                    <table className="ailora-data-table">
                      <thead>
                        <tr>
                          {sheet.headers.map((h, i) => (
                            <th key={i} scope="col">
                              {h}
                            </th>
                          ))}
                        </tr>
                      </thead>
                      <tbody>
                        {sheet.rows.map((row, rIdx) => (
                          <tr key={rIdx}>
                            {row.map((cell, cIdx) => (
                              <td key={cIdx}>{cell}</td>
                            ))}
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                  <div
                    className="text-xs flex items-center justify-between"
                    style={{ color: 'var(--ailora-text-muted)' }}
                  >
                    <span className="tabular-nums">
                      {isEn
                        ? `${sheet.rows.length} shown of ${sheet.totalRows} rows`
                        : `显示 ${sheet.rows.length} / 共 ${sheet.totalRows} 行`}
                    </span>
                    <span>{sheet.name}</span>
                  </div>
                </div>
              );
            })()}
          </>
        ) : (
          <div className="py-10 text-center text-xs" style={{ color: 'var(--ailora-text-muted)' }}>
            {isEn
              ? 'Unable to parse spreadsheet preview. Use Download above.'
              : '暂无法预览此表格，请通过右上角下载查看原文件。'}
          </div>
        )}
      </div>
    );
  }
  if (activeItemKind === 'slides') {
    return (
      /* Rich Presentation Slide Deck Outline Stage */
      <div className="space-y-3">
        {officePreviewLoading ? (
          <div
            className="collection-doc-sheet rounded-[22px] p-10 text-center text-xs"
            style={{ color: 'var(--ailora-text-muted)' }}
          >
            {isEn ? 'Reading slides…' : '正在整理幻灯片页面…'}
          </div>
        ) : officePreview?.kind === 'slides' && officePreview.slides.length > 0 ? (
          <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
            {officePreview.slides.map((slide) => (
              <div
                key={slide.index}
                className="collection-doc-sheet rounded-[20px] p-5 space-y-2.5"
              >
                <div className="flex items-center justify-between gap-2">
                  <span
                    className="rounded-full px-2 py-0.5 text-xs tabular-nums"
                    style={{
                      background: 'var(--ailora-surface-subtle)',
                      color: 'var(--ailora-accent-seal)',
                    }}
                  >
                    {isEn ? `Slide ${slide.index}` : `第 ${slide.index} 页`}
                  </span>
                </div>
                <h3 className="ailora-serif text-base font-medium m-0">{slide.title}</h3>
                {slide.bullets.length > 0 ? (
                  <ul
                    className="m-0 pl-4 space-y-1 text-xs leading-relaxed"
                    style={{ color: 'var(--ailora-text-secondary)' }}
                  >
                    {slide.bullets.map((b, i) => (
                      <li key={i}>{b}</li>
                    ))}
                  </ul>
                ) : null}
              </div>
            ))}
          </div>
        ) : (
          <div
            className="collection-doc-sheet rounded-[22px] p-10 text-center text-xs"
            style={{ color: 'var(--ailora-text-muted)' }}
          >
            {isEn
              ? 'Unable to preview slides. Use Download above.'
              : '暂无法预览此演示文稿，请下载原文件查看。'}
          </div>
        )}
      </div>
    );
  }
  if (activeItemKind === 'document') {
    return (
      /* Word Document Editorial Reader */
      <article className="collection-doc-sheet mx-auto max-w-[760px] rounded-[22px] px-6 py-7 sm:px-10 sm:py-9 ailora-serif text-[15.5px] leading-[1.84] space-y-4">
        {officePreviewLoading ? (
          <div className="py-8 text-center text-xs" style={{ color: 'var(--ailora-text-muted)' }}>
            {isEn ? 'Reading document…' : '正在加载文档正文…'}
          </div>
        ) : officePreview?.kind === 'document' && officePreview.paragraphs.length > 0 ? (
          officePreview.paragraphs.map((para, pIdx) => (
            <p key={pIdx} className="m-0">
              {para}
            </p>
          ))
        ) : (
          <div className="py-8 text-center text-xs" style={{ color: 'var(--ailora-text-muted)' }}>
            {isEn ? 'Use Download above to view this document.' : '请点击右上角下载查看原文档。'}
          </div>
        )}
      </article>
    );
  }
  return (
    /* Binary / Downloadable Attachment Card */
    <div className="collection-doc-sheet rounded-[22px] p-10 flex flex-col items-center justify-center gap-4 text-center">
      <div
        className="w-14 h-14 rounded-2xl flex items-center justify-center"
        style={{
          background: 'var(--ailora-surface-subtle)',
          color: 'var(--ailora-accent-indigo)',
        }}
      >
        <FileText size={24} aria-hidden="true" />
      </div>
      <div className="space-y-1">
        <div className="ailora-serif text-base font-medium">{activeItem.title}</div>
      </div>
      <a
        href={`/api/library/${encodeURIComponent(activeItem.id)}/raw`}
        download={activeItem.title}
        className="ailora-btn ailora-btn-paper ailora-btn-sm rounded-full no-underline"
      >
        <Download size={16} aria-hidden="true" />
        <span>{isEn ? 'Download File' : '下载文件'}</span>
      </a>
    </div>
  );
}
