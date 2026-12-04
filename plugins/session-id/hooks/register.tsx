import type { Register } from 'claude-code'

// A row above the prompt: the first 8 characters of the session id and a button that puts the whole id on the
// clipboard. The id is read on every draw, so it follows a /clear or a resume.
export const register: Register = on => {
  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    if (e.props.hasSurvey) {
      return next(e)
    }

    const id = await $.session.id()
    const { Box, Button, Text } = $.ui.resolve(e)

    return (
      <Box>
        <Text dimColor>session {id.slice(0, 8)} </Text>
        <Button
          key="copy"
          label="copy"
          onPress={async press => {
            const r = await $.ui.copy({ text: id, surface: press.surface })
            $.ui.toast(r.isCopied ? `Session id copied: ${id}` : `Not copied (${r.reason}): ${id}`)
          }}
        />
      </Box>
    )
  })
}
