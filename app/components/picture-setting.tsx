import { useRef, useState, type ReactNode } from "react"
import { Camera, ImageUp, LoaderCircle, Trash2 } from "lucide-react"
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu"
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip"
import { SettingRow } from "./setting-row"

// The company's logo or a person's photo, as one row of the settings. The picture itself is the button: it opens the
// files, or a small menu once there is a picture to replace or remove. It is saved at once.
// The picture is opened here and saved as a fresh, small copy, so nothing else that was in the file is kept.
async function readPicture(file: File, photo: boolean, limit: number): Promise<Blob> {
  if (file.size > 20 * 1024 * 1024) throw new Error("Choose a picture of up to 20 MB.")
  const url = URL.createObjectURL(file)
  try {
    const image = new Image()
    image.src = url
    await image.decode().catch(() => { throw new Error("This file couldn’t be opened as a picture. Try a PNG or JPEG file.") })
    const { naturalWidth: width, naturalHeight: height } = image
    // A photo is cut to a square around its middle. A logo is never cut.
    const wide = photo ? Math.min(width, height) : width, high = photo ? wide : height
    for (const most of [512, 384, 256, 160]) {
      const scale = Math.min(1, most / Math.max(wide, high)), canvas = document.createElement("canvas")
      canvas.width = Math.max(1, Math.round(wide * scale)); canvas.height = Math.max(1, Math.round(high * scale))
      const ink = canvas.getContext("2d")!
      // A JPEG has nothing see-through: without this it would turn black.
      if (photo) { ink.fillStyle = "#fff"; ink.fillRect(0, 0, canvas.width, canvas.height) }
      ink.drawImage(image, (width - wide) / 2, (height - high) / 2, wide, high, 0, 0, canvas.width, canvas.height)
      const copy = await new Promise<Blob | null>(done => canvas.toBlob(done, photo ? "image/jpeg" : "image/png", .9))
      if (copy && copy.size <= limit) return copy
    }
    throw new Error("This picture has too much detail. Choose a simpler one.")
  } finally { URL.revokeObjectURL(url) }
}

/** `picture` is the address of the saved one. `empty` stands in its place until there is one: the first letter of the company, or the person's avatar. `onSave` gets null to remove it and throws an Error with the words to show. */
export function PictureSetting({ id, label, help, picture, empty, photo = false, limit = 128 * 1024, onSave }: {
  id: string; label: string; help: string; picture?: string | null; empty: ReactNode; photo?: boolean; limit?: number
  onSave: (picture: Blob | null) => Promise<void>
}) {
  const input = useRef<HTMLInputElement>(null), button = useRef<HTMLButtonElement>(null)
  const [busy, setBusy] = useState(false), [problem, setProblem] = useState(""), [status, setStatus] = useState("")
  const [open, setOpen] = useState(false), [hint, setHint] = useState(false)
  // Focus that comes back by itself shows no hint. It would cover the picture that was just changed.
  const quiet = useRef(false)
  const what = label.toLowerCase(), name = `${picture ? "Change" : "Add"} ${what}`
  const choose = () => { if (!busy) input.current?.click() }
  async function save(file: File | null) {
    setBusy(true); setProblem(""); setStatus("")
    try {
      await onSave(file && await readPicture(file, photo, limit))
      setStatus(file ? `${label} saved.` : `${label} removed.`)
    } catch (error) { setProblem((error as Error).message) }
    setBusy(false)
    quiet.current = true
    button.current?.focus()
  }
  return (
    <SettingRow id={id} label={label} help={help} error={problem} status={status}>
      <input ref={input} type="file" accept="image/*" hidden
        onChange={event => { const file = event.target.files?.[0]; event.target.value = ""; if (file) void save(file) }} />
      <div data-picture-setting="">
        <DropdownMenu open={open} onOpenChange={next => setOpen(next && !busy)}>
          <TooltipProvider delayDuration={300}><Tooltip open={hint && !open && !busy} onOpenChange={next => setHint(next && !quiet.current)}>
            <TooltipTrigger asChild>
              {/* Without a picture there is nothing to choose between, so a press opens the files at once. */}
              <DropdownMenuTrigger asChild
                onPointerDown={event => { if (!picture) event.preventDefault() }}
                onKeyDown={event => { if (picture || !["Enter", " ", "ArrowDown"].includes(event.key)) return; event.preventDefault(); if (event.key !== "ArrowDown") choose() }}>
                <button ref={button} type="button" data-picture-button={photo ? "photo" : "logo"} data-busy={busy || undefined} aria-label={name} aria-describedby={`${id}-help`} aria-disabled={busy}
                  {...(!picture && { "aria-haspopup": undefined, "aria-expanded": undefined })}
                  onClick={() => { if (!picture) choose() }} onBlur={() => { quiet.current = false }} onPointerLeave={() => { quiet.current = false }}>
                  <span data-picture={photo ? "photo" : "logo"}>
                    {picture ? <img src={picture} alt="" /> : empty}
                    <span data-picture-layer="" aria-hidden="true">{busy ? <LoaderCircle data-picture-wait="" /> : <Camera />}</span>
                  </span>
                  <span data-picture-badge="" aria-hidden="true"><Camera /></span>
                </button>
              </DropdownMenuTrigger>
            </TooltipTrigger>
            <TooltipContent>{name}</TooltipContent>
          </Tooltip></TooltipProvider>
          <DropdownMenuContent align="end" onCloseAutoFocus={() => { quiet.current = true }}>
            <DropdownMenuItem onSelect={choose}><ImageUp aria-hidden="true" />Choose another</DropdownMenuItem>
            <DropdownMenuItem variant="destructive" onSelect={() => { void save(null) }}><Trash2 aria-hidden="true" />Remove {what}</DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
    </SettingRow>
  )
}
