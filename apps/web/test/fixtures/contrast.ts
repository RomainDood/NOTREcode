import type { Page } from '@playwright/test'
import { Effect } from 'effect'

/**
 * Text below 4.5:1 (3:1 from 24 px, or 18.66 px bold) against the background it is painted on, as
 * `text (ratio fg on bg)`. Colors go through a canvas, so `oklch()`, `color-mix()` and alpha all resolve to sRGB;
 * translucent backgrounds are composited over their ancestors. Disabled controls are exempt (WCAG 1.4.3). `scope` reads
 * one part of the page (a panel's body, a popover); the whole page by default.
 */
export const lowContrast = (page: Page, scope = 'body') =>
  Effect.promise(() =>
    page.evaluate(async root => {
      // Colors are read once transitions settle: a tab mid-fade is not the color a person reads.
      await Promise.all(document.getAnimations().map(animation => animation.finished.catch(() => undefined)))
      const context = document.createElement('canvas').getContext('2d', { willReadFrequently: true })
      if (context === null) return ['no canvas']
      const rgba = (color: string): [number, number, number, number] => {
        context.clearRect(0, 0, 1, 1)
        context.fillStyle = '#000'
        context.fillStyle = color
        context.fillRect(0, 0, 1, 1)
        const [r = 0, g = 0, b = 0, a = 0] = context.getImageData(0, 0, 1, 1).data
        return [r, g, b, a / 255]
      }
      const over = (top: [number, number, number, number], bottom: [number, number, number]): [number, number, number] => [
        top[0] * top[3] + bottom[0] * (1 - top[3]),
        top[1] * top[3] + bottom[1] * (1 - top[3]),
        top[2] * top[3] + bottom[2] * (1 - top[3]),
      ]
      const background = (element: Element | null): [number, number, number] => {
        if (element === null) return [255, 255, 255]
        const color = rgba(getComputedStyle(element).backgroundColor)
        const below: [number, number, number] =
          color[3] >= 1 ? [0, 0, 0] : background(element.parentElement ?? (element === document.documentElement ? null : document.documentElement))
        if (element === document.documentElement && color[3] === 0) return getComputedStyle(document.body).colorScheme === 'dark' ? [0, 0, 0] : [255, 255, 255]
        return color[3] === 0 ? below : over(color, below)
      }
      const luminance = (rgb: [number, number, number]) => {
        const channel = (value: number) => {
          const c = value / 255
          return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4
        }
        return 0.2126 * channel(rgb[0]) + 0.7152 * channel(rgb[1]) + 0.0722 * channel(rgb[2])
      }
      const findings: Array<string> = []
      for (const element of document.querySelectorAll(`${root} *`)) {
        const own = [...element.childNodes].some(node => node.nodeType === Node.TEXT_NODE && (node.textContent ?? '').trim() !== '')
        if (!own) continue
        const box = element.getBoundingClientRect()
        const style = getComputedStyle(element)
        // Screen-reader-only text (1 px, clipped, or a 0 px font under a drawn mark) is not painted.
        if (box.width < 2 || box.height < 2 || style.visibility === 'hidden' || Number(style.opacity) === 0 || Number.parseFloat(style.fontSize) === 0) continue
        if (element.closest('[disabled], [aria-disabled="true"], [aria-hidden="true"]') !== null) continue
        const bg = background(element)
        const fg = over(rgba(style.color), bg)
        const [light, dark] = [luminance(fg), luminance(bg)].sort((a, b) => b - a)
        const ratio = ((light ?? 0) + 0.05) / ((dark ?? 0) + 0.05)
        const size = Number.parseFloat(style.fontSize)
        const large = size >= 24 || (size >= 18.66 && Number(style.fontWeight) >= 700)
        if (ratio < (large ? 3 : 4.5))
          findings.push(
            `${(element.textContent ?? '').trim().slice(0, 24)} (${ratio.toFixed(2)} rgb(${fg.map(Math.round).join(',')}) on rgb(${bg.map(Math.round).join(',')}))`,
          )
      }
      return findings
    }, scope),
  )
