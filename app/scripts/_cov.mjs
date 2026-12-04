import { unzipSync } from 'fflate'
import fs from 'node:fs'
import path from 'node:path'
const dir = 'D:/projects/reading/书/zlib下载'
const file = fs.readdirSync(dir).find(f => f.includes('0到1'))
const zip = unzipSync(new Uint8Array(fs.readFileSync(path.join(dir, file))))
const dec = new TextDecoder()
const names = Object.keys(zip)
console.log('条目:', names.length)
console.log('图片:', names.filter(n => /\.(jpg|jpeg|png|gif|svg)$/i.test(n)).slice(0, 8))
const opfPath = names.find(n => n.endsWith('.opf'))
const opf = dec.decode(zip[opfPath])
console.log('meta cover:', /<meta[^>]*name=["']cover["'][^>]*>/i.exec(opf)?.[0] || '无')
console.log('properties=cover-image:', /<item[^>]*properties="[^"]*cover-image[^"]*"[^>]*>/i.exec(opf)?.[0] || '无')
console.log('manifest 前几条:')
for (const m of opf.matchAll(/<item\b[^>]*>/g)) console.log('  ', m[0].slice(0, 110))
