window.__ModuleLoader__.load({
  id: '@pa-agentmsg/dsh',
  factory: require => {
    const { createElement: h, useEffect, useState } = require('react')
    const { attentionRowsSlot, modelRowsSlot, ModelRow, ownerRows, SettingRow, useOwnerForm } = require('@pa-ui/dsh')
    const id = 'pa-agentmsg'
    const inject = ['slots', 'configForms']
    const levels = [[2, '少'], [5, '适中'], [10, '多']]

    function apply(ctx) {
      const form = ctx.configForms.get(id)
      function Models({ groups, loading, agentName }) {
        const { value, disabled, error, write } = useOwnerForm(form)
        const [roles, setRoles] = useState([])
        useEffect(() => {
          const abort = new AbortController()
          void fetch('/pa-ui/model-roles', { signal: abort.signal }).then(response => response.ok ? response.json() : [])
            .then(items => { if (!abort.signal.aborted) setRoles(items) }).catch(() => {})
          return () => { abort.abort() }
        }, [])
        return h('div', null, roles.map(agent => h(ModelRow, {
          key: agent.id, title: agent.main ? agentName : agent.id === 'info' ? '信息' : agent.name,
          value: value?.roleModels?.[agent.id], fallback: agent.defaultModel || '使用默认模型',
          groups, disabled: disabled || loading, onChange: model => write(['roleModels', agent.id], model),
        })), error && h('p', { className: 'pa-error', role: 'alert' }, error))
      }
      function Attention() {
        const { value, disabled, error, write } = useOwnerForm(form)
        const quiet = value?.quietHours ?? { enabled: false, start: '23:30', end: '07:30' }
        const cap = value?.limits?.dailyNotifyCap ?? 5
        const times = [['start', '免打扰开始'], ['end', '免打扰结束']]
        return h('div', null, h(SettingRow, { title: '免打扰' },
          h('input', { type: 'time', className: 'pa-field', 'aria-label': times[0][1], value: quiet.start,
            disabled, onChange: event => { if (event.target.value) void write(['quietHours', 'start'], event.target.value) } }),
          h('span', { className: 'pa-meta' }, '到'),
          h('input', { type: 'time', className: 'pa-field', 'aria-label': times[1][1], value: quiet.end,
            disabled, onChange: event => { if (event.target.value) void write(['quietHours', 'end'], event.target.value) } }),
          h('label', null, h('input', { type: 'checkbox', role: 'switch', checked: quiet.enabled, disabled,
            onChange: event => write(['quietHours', 'enabled'], event.target.checked) }), quiet.enabled ? '已开启' : '已关闭'),
        ), h(SettingRow, { title: '主动找你', detail: cap ? '每天最多 ' + cap + ' 次' : '每天不限次数' },
          h('div', { className: 'pa-segment', role: 'group', 'aria-label': '主动找你的频率' },
            levels.map(([limit, label]) => h('button', {
              key: limit, type: 'button', 'aria-pressed': cap === limit, disabled,
              onClick: () => write(['limits', 'dailyNotifyCap'], limit),
            }, label)))),
        error && h('p', { className: 'pa-error', role: 'alert' }, error))
      }
      ctx.effect(() => ownerRows(ctx, id, modelRowsSlot, Models, 10))
      ctx.effect(() => ownerRows(ctx, id, attentionRowsSlot, Attention, 10))
    }
    return { apply, inject }
  },
})
