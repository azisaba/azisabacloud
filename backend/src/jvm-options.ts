// JVM options are set by users with only the 'manage' permission. Several JVM
// options run commands or load code (-XX:OnOutOfMemoryError, -XX:OnError,
// -javaagent, -agentpath, @argfiles, ...), which would bypass the separate
// 'files' and 'commands' permissions. Only a small set of tuning options is allowed.

const size = '[0-9]{1,12}[kKmMgGtT]?'
const value = '[A-Za-z0-9._:/,+-]{1,256}'

// Properties that only tune Paper, Minecraft or console output.
const propertyPrefixes = [
  'file.encoding', 'sun.stdout.encoding', 'sun.stderr.encoding', 'stdout.encoding', 'stderr.encoding',
  'user.timezone', 'user.language', 'user.country', 'java.awt.headless',
  'paper.', 'Paper.', 'com.mojang.eula.agree', 'using.aikars.flags', 'aikars.new.flags',
  'net.kyori.', 'terminal.', 'jline.', 'disable.watchdog', 'IReallyKnowWhatIAmDoingISwear',
  'log4j2.formatMsgNoLookups',
]

// Options of the form -XX:Name=Value take numeric values only and must not run commands or read files.
const deniedValueOptions = new Set([
  'OnError', 'OnOutOfMemoryError', 'Flags', 'VMOptionsFile', 'ErrorFile', 'HeapDumpPath',
  'CompileCommand', 'CompileCommandFile', 'CompilerDirectivesFile', 'SharedArchiveFile',
  'ArchiveClassesAtExit', 'DumpLoadedClassList', 'SharedClassListFile', 'LogFile',
  'StartFlightRecording', 'FlightRecorderOptions', 'NativeMemoryTracking',
])

const patterns: RegExp[] = [
  new RegExp(`^-X(?:ms|mx|ss|mn)${size}$`),
  /^-XX:[+-][A-Za-z][A-Za-z0-9_]{0,99}$/,
  new RegExp(`^-XX:([A-Za-z][A-Za-z0-9_]{0,99})=(?:${size}|[0-9]{1,12}(?:\\.[0-9]{1,6})?)$`),
  /^--add-(?:opens|exports)=[A-Za-z0-9_.]{1,200}\/[A-Za-z0-9_.]{1,200}=[A-Za-z0-9_.,-]{1,200}$/,
  /^--enable-preview$/,
  /^--enable-native-access=ALL-UNNAMED$/,
]

function allowedProperty(token: string) {
  const match = new RegExp(`^-D([A-Za-z][A-Za-z0-9._-]{0,199})(?:=(${value}))?$`).exec(token)
  if (!match) return false
  const name = match[1]
  return propertyPrefixes.some((prefix) => prefix.endsWith('.') ? name.startsWith(prefix) : name === prefix)
}

function allowedToken(token: string) {
  if (token.startsWith('-D')) return allowedProperty(token)
  if (!patterns.some((pattern) => pattern.test(token))) return false
  const option = /^-XX:([A-Za-z0-9_]+)=/.exec(token)
  return !option || !deniedValueOptions.has(option[1])
}

/** Returns the trimmed options, or undefined when any token is not allowed. */
export function validateJvmOpts(input: string): string | undefined {
  const text = input.trim()
  if (!text) return ''
  if (text.length > 4096 || /[\x00-\x1f\x7f]/.test(text)) return undefined
  const tokens = text.split(/ +/)
  if (tokens.length > 64 || !tokens.every(allowedToken)) return undefined
  return tokens.join(' ')
}
