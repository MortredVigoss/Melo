// The instructions of the prompt skills a turn starts with (agents/skillMatcher.js). A skill that runs a loop of its
// own, and a prompt skill the message did not name, is a tool instead.
export function summarizeSkillsPrompts(skills) {
  return skills
    .filter(skill => skill.enabled && skill.type !== 'executable' && typeof skill.systemPrompt === 'string' && skill.systemPrompt.trim())
    .map(skill => `Skill: ${skill.name}\n${skill.systemPrompt}`)
    .join('\n\n');
}
