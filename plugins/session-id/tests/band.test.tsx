import { expect, test } from 'claude-code/testing'

const ID = '9f791b45-0a8c-4aad-a4af-88290b40c1f9'
const BAND = { plugin: 'session-id', surface: 'terminal', component: 'AbovePrompt' } as const

test('the row shows the short id, and copy puts the whole id on the clipboard', async ($, on) => {
  const copied: string[] = []
  const toasts: string[] = []
  on('session.id', () => ({ value: ID }))
  on('ui.copy', (_, e) => {
    copied.push(e.text)

    return { value: { isCopied: true } }
  })
  on('ui.toast', (_, e) => {
    toasts.push(e.text)

    return { value: undefined }
  })

  const ui = await $.ui.mount({ ...BAND, props: { hasSurvey: false } })
  expect((await ui.find({ type: 'Text', text: /session/ }))?.text).toBe('session 9f791b45 ')
  await ui.press({ key: 'copy' })

  expect(copied).toEqual([ID])
  expect(toasts).toEqual([`Session id copied: ${ID}`])
  await ui.unmount()
})

test('a refused copy still shows the id in the toast', async ($, on) => {
  const toasts: string[] = []
  on('session.id', () => ({ value: ID }))
  on('ui.copy', () => ({ value: { isCopied: false, reason: 'no-clipboard' } }))
  on('ui.toast', (_, e) => {
    toasts.push(e.text)

    return { value: undefined }
  })

  const ui = await $.ui.mount({ ...BAND, props: { hasSurvey: false } })
  await ui.press({ key: 'copy' })

  expect(toasts).toEqual([`Not copied (no-clipboard): ${ID}`])
  await ui.unmount()
})

test('no row while the survey is shown', async ($, on) => {
  on('session.id', () => ({ value: ID }))
  const ui = await $.ui.mount({ ...BAND, props: { hasSurvey: true } })

  expect(await ui.find({ type: 'Button' })).toBeUndefined()
  await ui.unmount()
})
