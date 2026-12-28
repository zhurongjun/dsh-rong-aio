import { useState } from 'react'
import {
  Button,
  IconDownloadOutlineRegular,
  IconEditOutlineRegular,
  IconEllipsisOutlineRegular,
  IconTrashOutlineRegular,
  Menu,
  Tag,
} from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { CatalogPrompt } from '../shared/state.ts'

export function TemplateLibrary({
  templates,
  query,
  disabled,
  onEdit,
  onExport,
  onDelete,
}: {
  templates: CatalogPrompt[]
  query: string
  disabled: boolean
  onEdit: (template: CatalogPrompt) => void
  onExport: (template: CatalogPrompt) => void
  onDelete: (template: CatalogPrompt) => void
}) {
  const [menu, setMenu] = useState('')
  const normalized = query.trim().toLocaleLowerCase()
  const matches = templates.filter((template) =>
    [template.name, template.display_name, template.description].some((value) =>
      value.toLocaleLowerCase().includes(normalized),
    ),
  )

  return (
    <div className="rong-inject-library">
      {matches.length ? (
        <ul className="rong-inject-template-grid" aria-label="破甲词">
          {matches.map((template) => (
            <li
              className="rong-inject-template-card"
              data-disabled={disabled || undefined}
              key={template.file}
            >
              <div className="rong-inject-template-head">
                <button
                  type="button"
                  className="rong-inject-template-open"
                  disabled={disabled}
                  aria-label={`编辑${template.display_name}（${template.name}）`}
                  title={template.display_name}
                  onClick={() => onEdit(template)}
                >
                  {template.display_name}
                </button>

                <div className="rong-inject-template-actions">
                  <Menu
                    open={menu === template.file}
                    onClose={() => setMenu('')}
                    portal
                    align="end"
                    dense
                    anchor={
                      <Button
                        size="sm"
                        variant="ghost"
                        className="rong-inject-template-menu-btn"
                        disabled={disabled}
                        icon={<IconEllipsisOutlineRegular size={16} />}
                        aria-label={`${template.display_name}的操作`}
                        aria-haspopup="menu"
                        aria-expanded={menu === template.file}
                        onClick={() => setMenu(menu === template.file ? '' : template.file)}
                      />
                    }
                    items={[
                      { id: 'edit', label: '编辑', icon: <IconEditOutlineRegular /> },
                      {
                        id: 'export',
                        label: '导出 Markdown',
                        icon: <IconDownloadOutlineRegular />,
                      },
                      { type: 'separator', id: 'delete-separator' },
                      {
                        id: 'delete',
                        label: '删除',
                        icon: <IconTrashOutlineRegular />,
                        danger: true,
                      },
                    ]}
                    onSelect={(action) => {
                      setMenu('')
                      if (action === 'edit') onEdit(template)
                      else if (action === 'export') onExport(template)
                      else onDelete(template)
                    }}
                  />
                </div>
              </div>

              {template.description && (
                <p className="rong-inject-template-description" title={template.description}>
                  {template.description}
                </p>
              )}

              <div className="rong-inject-template-meta">
                <Tag tone="neutral" className="rong-inject-template-identity">
                  <code className="rong-truncate" title={template.name}>
                    {template.name}
                  </code>
                </Tag>
                {template.conflict && (
                  <Tag tone="danger" className="rong-inject-template-status">
                    名称冲突
                  </Tag>
                )}
              </div>
            </li>
          ))}
        </ul>
      ) : (
        <p className="rong-inject-library-empty" role="status">
          {normalized ? '没有匹配的破甲词' : '暂无破甲词，可新建或导入 Markdown。'}
        </p>
      )}
    </div>
  )
}
