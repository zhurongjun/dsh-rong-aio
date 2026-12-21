import { useId, useState } from 'react'
import {
  Button,
  IconChevronDownOutlineRegular,
  IconChevronRightOutlineRegular,
  IconDownloadOutlineRegular,
  IconEditOutlineRegular,
  IconEllipsisOutlineRegular,
  IconTrashOutlineRegular,
  Menu,
  Tag,
} from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { CatalogPrompt, Scope } from '../shared/state.ts'

export interface LibraryView {
  query: string
  expanded: Record<Scope, boolean>
}

export function TemplateLibrary({
  templates,
  workspace,
  view,
  onViewChange,
  disabled,
  onEdit,
  onExport,
  onDelete,
}: {
  templates: CatalogPrompt[]
  workspace: string
  view: LibraryView
  onViewChange: (view: LibraryView) => void
  disabled: boolean
  onEdit: (template: CatalogPrompt) => void
  onExport: (template: CatalogPrompt) => void
  onDelete: (template: CatalogPrompt) => void
}) {
  const id = useId()
  const [menu, setMenu] = useState('')
  const query = view.query.trim().toLocaleLowerCase()
  const scopes: Scope[] = workspace ? ['user', 'workspace'] : ['user']

  return (
    <div className="rong-inject-library">
      {scopes.map((scope) => {
        const label = scope === 'user' ? '全局' : '工程'
        const all = templates.filter((template) => template.scope === scope)
        const matches = all.filter((template) =>
          [template.name, template.display_name, template.description].some((value) =>
            value.toLocaleLowerCase().includes(query),
          ),
        )
        const open = view.expanded[scope]
        const groupId = `${id}-${scope}`

        return (
          <section className="rong-inject-library-group" key={scope} aria-labelledby={groupId}>
            <div className="rong-inject-library-head">
              <button
                type="button"
                className="rong-inject-library-toggle"
                id={groupId}
                aria-expanded={open}
                aria-controls={`${groupId}-body`}
                onClick={() => {
                  setMenu('')
                  onViewChange({ ...view, expanded: { ...view.expanded, [scope]: !open } })
                }}
              >
                <span className="rong-inject-library-label">{label}</span>
                {open ? (
                  <IconChevronDownOutlineRegular size={14} />
                ) : (
                  <IconChevronRightOutlineRegular size={14} />
                )}
              </button>
              <span className="rong-inject-library-count">
                {query ? `${matches.length} / ${all.length}` : all.length}
              </span>
            </div>

            <div className="rong-inject-library-body" id={`${groupId}-body`} hidden={!open}>
              {matches.length ? (
                <ul className="rong-inject-template-grid" aria-label={`${label}破甲词`}>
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
                            open={menu === template.file && open}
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
                                aria-expanded={menu === template.file && open}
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
                        <p
                          className="rong-inject-template-description"
                          title={template.description}
                        >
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
                  {query ? '没有匹配的破甲词' : `暂无${label}破甲词，可新建或导入 Markdown。`}
                </p>
              )}
            </div>
          </section>
        )
      })}
    </div>
  )
}
