import art from "./ascii-art.txt?raw"
import "./ascii-wordmark.css"

// The file pads the art with blank lines and a common left indent; both would offset the ink from the box centre.
const lines = art.split("\n").slice(art.split("\n").findIndex((line) => line.trim() !== ""))
while (lines.length && lines[lines.length - 1].trim() === "") lines.pop()
const indent = Math.min(...lines.map((line) => line.length - line.trimStart().length))

export const ASCII_ART = lines.map((line) => line.slice(indent)).join("\n")

export function AsciiWordmark(props: { class?: string }) {
  return (
    <pre data-component="ascii-wordmark" aria-hidden="true" classList={{ [props.class ?? ""]: !!props.class }}>
      {ASCII_ART}
    </pre>
  )
}
