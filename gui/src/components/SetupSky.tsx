// The setup screen's picture: a long exposure of the night over a mountain lake. The stars turn about Cavvy's mark, and
// each agent that's connected leaves a trail of its own in its colour, its mark at the head: an arc with a dot at its
// leading end, as Cavvy's own mark is. Going on, the night moves towards morning.
//
// One pass of a shader draws all of it (the trails are worked out for each pixel, so the lake mirrors them for nothing),
// and only while something in it moves: it stands still otherwise, and costs nothing. The mountains are a picture of
// how they take the light, not of the light (design/setup/terrain.ts), lit here for the hour.

import { createEffect, For, onCleanup, onMount, Show, untrack } from "solid-js";
import terrainUrl from "../assets/setup-terrain.webp";
import { isWindowShown } from "../lib/platform";
import { motionMs } from "./LiveLine";
import { Mark } from "./ui/bits";
import { ProviderIcon } from "./ui/ProviderIcon";

type Rgb = [number, number, number];
const TAU = Math.PI * 2;

/** An agent's trail: how far out it is (of the picture's half width), where it heads (degrees clockwise from the right), how long, and its colour. */
const TRAILS: Record<string, { r: number; head: number; long: number; color: Rgb }> = {
    "claude-code": { r: 0.4, head: 318, long: 120, color: [0.92, 0.53, 0.4] },
    codex: { r: 0.56, head: 214, long: 96, color: [0.93, 0.95, 1] },
    antigravity: { r: 0.72, head: 292, long: 84, color: [0.36, 0.62, 1] },
    grok: { r: 0.88, head: 236, long: 66, color: [0.86, 0.88, 0.92] },
    opencode: { r: 0.48, head: 24, long: 84, color: [0.98, 0.86, 0.66] },
};
/** A provider used with a key: these places, in the order they're added. */
const KEY_TRAILS: { r: number; head: number; long: number; color: Rgb }[] = [
    { r: 0.64, head: 352, long: 78, color: [0.55, 0.86, 0.74] },
    { r: 0.8, head: 334, long: 60, color: [0.95, 0.8, 0.5] },
    { r: 0.96, head: 268, long: 48, color: [0.72, 0.78, 0.98] },
];
const MAX = 8;

/** The hours it can be: colours of the sky from its top down to the horizon, of the low light on the mountains, of the sky's light on them, and how bright the stars are. */
interface Hour { top: Rgb; mid: Rgb; low: Rgb; sun: Rgb; sky: Rgb; stars: number }
const HOURS: Hour[] = [
    // Night, moonlit.
    { top: [0.022, 0.032, 0.058], mid: [0.05, 0.08, 0.128], low: [0.17, 0.225, 0.28], sun: [0.43, 0.52, 0.64], sky: [0.07, 0.1, 0.15], stars: 1 },
    // First light.
    { top: [0.03, 0.05, 0.095], mid: [0.12, 0.185, 0.27], low: [0.66, 0.45, 0.33], sun: [0.66, 0.5, 0.46], sky: [0.1, 0.135, 0.2], stars: 0.85 },
    // Dusk, for a light window.
    { top: [0.12, 0.215, 0.34], mid: [0.33, 0.47, 0.6], low: [0.86, 0.72, 0.6], sun: [0.86, 0.72, 0.65], sky: [0.23, 0.32, 0.43], stars: 0.8 },
    // Sunrise, for a light window.
    { top: [0.25, 0.4, 0.57], mid: [0.54, 0.68, 0.78], low: [0.97, 0.82, 0.66], sun: [1.08, 0.86, 0.68], sky: [0.35, 0.45, 0.56], stars: 0.6 },
];

const VERT = `attribute vec2 a;void main(){gl_Position=vec4(a,0.,1.);}`;
const FRAG = `precision highp float;
uniform vec2 size;uniform float dpr;uniform vec2 pole;uniform float shore;uniform float wide;
uniform float turned;uniform float stars;
uniform vec3 top;uniform vec3 mid;uniform vec3 low;uniform vec3 sun;uniform vec3 skyl;
uniform vec4 trail[${MAX}];uniform vec3 tint[${MAX}];uniform sampler2D land;
const float TAU=6.2831853;
float hash(float n){return fract(sin(n*127.1)*43758.5453);}
float hash2(vec2 p){return fract(sin(dot(p,vec2(127.1,311.7)))*43758.5453);}
float noise(vec2 p){vec2 i=floor(p),f=fract(p);f=f*f*(3.-2.*f);
 return mix(mix(hash2(i),hash2(i+vec2(1,0)),f.x),mix(hash2(i+vec2(0,1)),hash2(i+vec2(1,1)),f.x),f.y);}
float fbm(vec2 p){return noise(p)*.5+noise(p*2.1+3.7)*.3+noise(p*4.3+9.1)*.2;}
/* How far behind the head a point on its circle is, in turns of the sky. */
float behind(float head,float a){return mod(head-a,TAU);}
vec3 field(float r,float a,float gap,float seed,float px){
 vec3 c=vec3(0.);float id=floor(r/gap);
 float h=hash(id+seed);float r0=(id+.25+.5*h)*gap;
 float line=1.-smoothstep(.25,.35+px,abs(r-r0));
 if(line<=0.)return c;
 for(int k=0;k<3;k++){
  float s=id*3.+float(k)+seed*7.;
  float m=hash(s+.5);m=.1+.9*m*m*m*m;
  float b=behind(hash(s+.1)*TAU+turned,a);
  float len=turned*(.82+.18*hash(s+.9))+2.2/max(r,1.);
  float edge=px/max(r,1.);
  float on=smoothstep(0.,edge,b)*(1.-smoothstep(len-edge,len+edge,b));
  float cool=hash(s+.7);
  vec3 col=mix(vec3(.7,.82,1.),vec3(1.,.84,.66),smoothstep(.55,.95,cool));
  c+=col*m*on*mix(1.,.45,clamp(b/len,0.,1.));
 }
 return c*line;
}
vec3 heavens(vec2 p){
 float y=clamp(p.y/shore,0.,1.);
 vec3 c=mix(top,mid,smoothstep(0.,.72,y));
 c=mix(c,low,pow(smoothstep(.3,.9,y),2.3));
 c*=.94+.13*fbm(p*vec2(.0034,.0055)+2.);
 vec2 d=p-pole;float r=length(d),a=atan(d.y,d.x);if(a<0.)a+=TAU;
 float px=.75/dpr;
 vec3 s=field(r,a,4.6,1.,px)*.62+field(r,a,7.4,41.,px)*.75+field(r,a,12.8,83.,px);
 s*=smoothstep(46.,78.,r)*(1.-.92*smoothstep(.55,.98,y))*stars;
 c+=s*(1.-.55*dot(c,vec3(.33)));
 for(int i=0;i<${MAX};i++){
  vec4 t=trail[i];if(t.w<=0.||t.z<=0.)continue;
  float b=behind(t.y,a),off=abs(r-t.x);if(off>30.)continue;
  /* Ahead of its head, the light rounds it off. */
  if(b>t.z&&TAU-b<.6){off=length(d-t.x*vec2(cos(t.y),sin(t.y)));b=0.;}
  float w=1.05+.35*(1.-b/t.z);
  float along=1.-smoothstep(.12,1.,b/t.z);
  float core=(1.-smoothstep(w-px,w+px,off));
  float glow=exp(-off*off/52.)*.17+exp(-off/9.)*.07;
  c=mix(c,tint[i],core*along*t.w);
  c+=tint[i]*glow*along*t.w;
 }
 return c;
}
vec3 scene(vec2 p){
 vec3 c=heavens(p);
 float tall=wide*.34375;
 vec2 uv=vec2((p.x-pole.x)/wide+.5,(p.y-(shore-tall))/tall);
 if(uv.y>0.&&uv.x>0.&&uv.x<1.){
  float v=clamp(uv.y,.002,.998)/3.;
  float far=texture2D(land,vec2(uv.x,v+2./3.)).r;
  float there=smoothstep(.03,.12,far);
  if(there>0.){
   float l=pow(texture2D(land,vec2(uv.x,v)).r,1.8),s=pow(texture2D(land,vec2(uv.x,v+1./3.)).r,1.8);
   vec3 g=sun*l*1.3+skyl*s*2.1;
   /* Woods and rock are cooler than snow. */
   g*=mix(vec3(.74,.9,.98),vec3(1.),smoothstep(.12,.5,s));
   float f=clamp((far-.12)/.88,0.,1.);
   vec3 air=mix(mid,low,.42+.3*uv.y);
   g=mix(g,air,1.-exp(-f*.95));
   /* Mist where the slopes meet the lake. */
   float m=exp(-(shore-p.y)/(tall*.075))*(.55+.7*fbm(vec2(p.x*.008,p.y*.03)));
   g=mix(g,air,clamp(m*.62,0.,.8));
   c=mix(c,g,there);
  }
 }
 return c;
}
void main(){
 vec2 p=vec2(gl_FragCoord.x,size.y*dpr-gl_FragCoord.y)/dpr;
 vec3 c;
 if(p.y<=shore)c=scene(p);
 else{
  float d=p.y-shore,deep=d/max(size.y-shore,1.);
  /* Ripples: closer together and flatter the farther off. */
  float q=120./(d+7.);
  float w1=noise(vec2(p.x*.011*q+3.,q*13.)),w2=noise(vec2(p.x*.03*q-7.,q*31.));
  float wob=(w1-.5)*1.4+(w2-.5)*.8;
  float reach=1.+d*.042;
  vec3 m=vec3(0.);
  for(int k=0;k<8;k++){
   float o=(float(k)-3.5+hash2(gl_FragCoord.xy+float(k))-.5)*(.35+d*.062);
   m+=scene(vec2(p.x+wob*reach*1.1,shore-d*1.72-wob*reach*2.1+o));
  }
  c=m*.125;
  c=mix(c*vec3(.92,.97,1.),mix(top,mid,.5),.06+.34*deep);
  c+=low*.05*smoothstep(.62,.9,w1)*(1.-deep);
  c=mix(c,mix(mid,low,.6),.32*exp(-d/3.2));
 }
 c*=1.-.2*smoothstep(.55,1.15,length((p-vec2(size.x*.5,size.y*.45))/size));
 c+=(hash2(gl_FragCoord.xy)+hash2(gl_FragCoord.yx+17.)-1.)/255.;
 gl_FragColor=vec4(c,1.);
}`;

/** A value on its way somewhere: eased out from where it was when it was sent. */
class Glide {
    private a: number;
    private b: number;
    private t0 = 0;
    private ms = 0;
    constructor(v: number) {
        this.a = this.b = v;
    }
    to(v: number, ms: number, wait = 0) {
        if (v === this.b) return;
        const now = performance.now();
        this.a = this.at(now);
        this.b = v;
        this.t0 = now + wait;
        this.ms = ms;
    }
    at(now: number) {
        const k = this.ms ? Math.min(1, Math.max(0, (now - this.t0) / this.ms)) : 1;
        return this.a + (this.b - this.a) * (1 - (1 - k) ** 3.2);
    }
    moving(now: number) {
        return this.ms > 0 && now < this.t0 + this.ms;
    }
}

const mixed = (a: Rgb, b: Rgb, t: number): Rgb => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t];

/** How far the stars have turned when the screen comes up, once it's settled, and by the next step (radians). */
const TURN = { start: 0.012, first: 0.86, next: 1.5 };

/** `level`: 0 not there, 1 connected; between, on its way (signing in, installing). */
export interface SkyAgent { id: string; name: string; level: number }

/** `later`: the second step, nearer morning. `light`: the window's own look. */
export function SetupSky(p: { agents: SkyAgent[]; later: boolean; light: boolean; onDrawn: () => void }) {
    let canvas!: HTMLCanvasElement;
    let box!: HTMLDivElement;
    let mark!: HTMLDivElement;
    const heads = new Map<string, HTMLElement>();
    const turned = new Glide(TURN.start);
    const hour = new Glide(untrack(() => (p.light ? 2 : 0)));
    const shown = new Map<string, { long: Glide; on: Glide }>();
    /** The agents a trail is drawn for, each with its place: the known ones', then the keys', in order. */
    const places = () => {
        let key = 0;
        return p.agents.flatMap((a) => {
            const t = TRAILS[a.id] ?? KEY_TRAILS[key++];
            return t ? [{ ...a, ...t }] : [];
        }).slice(0, MAX);
    };
    let frame: number | undefined;
    let draw: ((now: number) => void) | undefined;
    const tick = (now: number) => {
        frame = undefined;
        now = Math.max(now, performance.now());
        draw?.(now);
        if (turned.moving(now) || hour.moving(now) || [...shown.values()].some((s) => s.long.moving(now) || s.on.moving(now))) ask();
    };
    const ask = () => void (frame ??= requestAnimationFrame(tick));

    onMount(() => {
        const gl = canvas.getContext("webgl", { alpha: false, antialias: false, powerPreference: "low-power" });
        const layout = () => {
            const w = box.clientWidth, h = box.clientHeight;
            // The sheet lies over the picture's right edge (setup.css): what's centred is centred in what shows.
            const over = parseFloat(getComputedStyle(box).getPropertyValue("--under")) || 0;
            return { w, h, x: (w - over) / 2, y: h * 0.385, shore: Math.round(h * 0.765), half: Math.min((w - over) / 2, h * 0.4) };
        };
        const place = (l: ReturnType<typeof layout>, now: number) => {
            mark.style.transform = `translate(${l.x}px, ${l.y}px) translate(-50%, -50%)`;
            return untrack(places).map((t) => {
                const s = shown.get(t.id);
                const on = s?.on.at(now) ?? 0;
                const long = ((s?.long.at(now) ?? 0) * t.long * TAU) / 360;
                const r = t.r * l.half;
                const tail = ((t.head - t.long) * TAU) / 360;
                const at = tail + long;
                const el = heads.get(t.id);
                if (el) {
                    el.style.transform = `translate(${l.x + Math.cos(at) * r}px, ${l.y + Math.sin(at) * r}px) translate(-50%, -50%)`;
                    el.style.opacity = String(on);
                }
                // The trail stops short of its mark.
                return { r, head: at - 15 / r, long: Math.max(0, long - 15 / r), on, color: t.color };
            });
        };
        const setUp = (gl: WebGLRenderingContext, picture: HTMLImageElement) => {
            const program = gl.createProgram()!;
            for (const [kind, src] of [[gl.VERTEX_SHADER, VERT], [gl.FRAGMENT_SHADER, FRAG]] as const) {
                const s = gl.createShader(kind)!;
                gl.shaderSource(s, src);
                gl.compileShader(s);
                gl.attachShader(program, s);
            }
            gl.linkProgram(program);
            if (!gl.getProgramParameter(program, gl.LINK_STATUS)) return undefined;
            gl.useProgram(program);
            gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
            gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
            const corner = gl.getAttribLocation(program, "a");
            gl.enableVertexAttribArray(corner);
            gl.vertexAttribPointer(corner, 2, gl.FLOAT, false, 0, 0);
            gl.bindTexture(gl.TEXTURE_2D, gl.createTexture());
            gl.texImage2D(gl.TEXTURE_2D, 0, gl.LUMINANCE, gl.LUMINANCE, gl.UNSIGNED_BYTE, picture);
            for (const [k, v] of [[gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE], [gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE], [gl.TEXTURE_MIN_FILTER, gl.LINEAR], [gl.TEXTURE_MAG_FILTER, gl.LINEAR]] as const) gl.texParameteri(gl.TEXTURE_2D, k, v);
            const at = new Map<string, WebGLUniformLocation | null>();
            return (n: string) => (at.has(n) ? at.get(n)! : (at.set(n, gl.getUniformLocation(program, n)), at.get(n)!));
        };
        let left = false;
        const picture = new Image();
        const ready = () => {
            const u = gl && setUp(gl, picture);
            draw = (now) => {
                const l = layout();
                if (!l.w || !l.h) return;
                const trails = place(l, now);
                if (!gl || !u) return;
                const dpr = Math.min(2, devicePixelRatio || 1);
                const w = Math.round(l.w * dpr), h = Math.round(l.h * dpr);
                if (canvas.width !== w || canvas.height !== h) (canvas.width = w), (canvas.height = h);
                gl.viewport(0, 0, w, h);
                const at = hour.at(now), i = Math.min(HOURS.length - 2, Math.floor(at)), a = HOURS[i]!, b = HOURS[i + 1]!, t = at - i;
                gl.uniform2f(u("size"), l.w, h / dpr);
                gl.uniform1f(u("dpr"), dpr);
                gl.uniform2f(u("pole"), l.x, l.y);
                gl.uniform1f(u("shore"), l.shore);
                gl.uniform1f(u("wide"), Math.max(l.w * 1.36, l.h * 1.12));
                gl.uniform1f(u("turned"), turned.at(now));
                gl.uniform1f(u("stars"), a.stars + (b.stars - a.stars) * t);
                for (const [n, k] of [["top", "top"], ["mid", "mid"], ["low", "low"], ["sun", "sun"], ["skyl", "sky"]] as const) gl.uniform3fv(u(n), mixed(a[k], b[k], t));
                for (let k = 0; k < MAX; k++) {
                    const s = trails[k];
                    gl.uniform4f(u(`trail[${k}]`), s?.r ?? 1, s ? ((s.head % TAU) + TAU) % TAU : 0, s?.long ?? 0, s?.on ?? 0);
                    gl.uniform3fv(u(`tint[${k}]`), s?.color ?? [0, 0, 0]);
                }
                gl.drawArrays(gl.TRIANGLES, 0, 3);
            };
            // Drawn at once, so the window comes up on it; the stars start to turn when it's seen.
            draw(performance.now());
            box.dataset.ready = "";
            p.onDrawn();
            const begin = () => {
                if (left) return;
                if (!isWindowShown()) return void setTimeout(begin, 60);
                turned.to(untrack(() => (p.later ? TURN.next : TURN.first)), motionMs(3200));
                ask();
            };
            begin();
        };
        // The mark has its place before there's a sky around it.
        place(layout(), performance.now());
        picture.onload = () => !left && ready();
        picture.onerror = () => p.onDrawn();
        picture.src = terrainUrl;
        const sizes = new ResizeObserver(() => draw?.(performance.now()));
        sizes.observe(box);
        // A graphics driver restarting takes the picture away: made again when it's back.
        const lost = (e: Event) => e.preventDefault();
        canvas.addEventListener("webglcontextlost", lost);
        canvas.addEventListener("webglcontextrestored", ready);
        onCleanup(() => {
            left = true;
            sizes.disconnect();
            if (frame !== undefined) cancelAnimationFrame(frame);
            canvas.removeEventListener("webglcontextlost", lost);
            canvas.removeEventListener("webglcontextrestored", ready);
            gl?.getExtension("WEBGL_lose_context")?.loseContext();
        });
    });

    createEffect(() => {
        // In turn, when several come on at once.
        let wait = 0;
        for (const a of p.agents) {
            let s = shown.get(a.id);
            if (!s) shown.set(a.id, (s = { long: new Glide(0), on: new Glide(0) }));
            const starts = a.level > 0 && s.on.at(performance.now()) === 0;
            s.long.to(a.level, motionMs(a.level ? 1500 : 500), starts ? wait : 0);
            s.on.to(a.level && 0.4 + 0.6 * a.level, motionMs(a.level ? 420 : 320), starts ? wait : 0);
            if (starts) wait += motionMs(180);
        }
        ask();
    });
    createEffect(() => {
        hour.to((p.light ? 2 : 0) + (p.later ? 1 : 0), motionMs(1800));
        if (box?.dataset.ready !== undefined) turned.to(p.later ? TURN.next : TURN.first, motionMs(2200));
        ask();
    });

    return (
        <div class="setup-sky" ref={box} aria-hidden="true">
            <canvas ref={canvas} />
            <div class="setup-sky-mark" ref={mark}>
                <Mark size={58} />
            </div>
            <For each={places().map((a) => a.id)}>
                {(id) => (
                    <span class="setup-sky-head" ref={(el) => (heads.set(id, el), onCleanup(() => heads.delete(id)))}>
                        <Show when={p.agents.find((a) => a.id === id)}>{(a) => <ProviderIcon id={id} name={a().name} size={17} />}</Show>
                    </span>
                )}
            </For>
        </div>
    );
}
