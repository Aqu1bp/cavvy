import Metal
import QuartzCore
import SwiftUI

/// The theme scenes, one fragment shader each, compiled when first shown. `work` (0 to 1) is how busy the agents are:
/// the rain comes down harder, more fireflies come out, a comet crosses, the light moves.
private let shaderSource = """
#include <metal_stdlib>
using namespace metal;
struct U { float2 res; float time; float work; int kind; int dark; };
struct V { float4 pos [[position]]; };
vertex V vtx(uint i [[vertex_id]]) { float2 p = float2((i << 1) & 2, i & 2); V o; o.pos = float4(p * 2 - 1, 0, 1); return o; }
static float h1(float2 p) { float3 q = fract(float3(p.xyx) * .1031); q += dot(q, q.yzx + 33.33); return fract((q.x + q.y) * q.z); }
static float2 h2(float2 p) { float3 q = fract(float3(p.xyx) * float3(.1031, .1030, .0973)); q += dot(q, q.yzx + 33.33); return fract((q.xx + q.yz) * q.zy); }
static float vn(float2 p) { float2 i = floor(p), f = fract(p); f = f*f*(3-2*f); return mix(mix(h1(i), h1(i+float2(1,0)), f.x), mix(h1(i+float2(0,1)), h1(i+float2(1,1)), f.x), f.y); }
static float fbm(float2 p) { float a = .5, s = 0; for (int i = 0; i < 4; i++) { s += a * vn(p); p = p * 2.03 + 17.; a *= .5; } return s; }

// ---- Night Rain: a street's lights out of focus, seen through a wet window.
static float3 city(float2 uv, float asp, float t, float blur) {
    float3 c = mix(float3(.030,.040,.075), float3(.105,.078,.135), smoothstep(.0, 1., uv.y));
    c += float3(.34,.17,.17) * exp(-pow((uv.y - .27) / .13, 2.)) * .55 + float3(.30,.14,.15) * exp(-pow((uv.y - 1.02) / .30, 2.)) * .5;
    const float3 pal[6] = { float3(1,.70,.36), float3(1,.44,.50), float3(1,.82,.48), float3(.37,.83,.82), float3(.48,.65,1), float3(.77,.55,1) };
    for (int i = 0; i < 32; i++) {
        float2 r = h2(float2(i, 3.7)); float s = h1(float2(i, 9.1));
        float2 q = float2(r.x * 1.15 - .07, i < 17 ? .035 + r.y * .30 : .36 + r.y * .66);
        q.x += sin(t * .05 + i) * .012;
        float rad = mix(.014, .058, s * s) * (1. + blur);
        float d = length((uv - q) * float2(asp, 1.));
        float disc = smoothstep(rad, rad * (.86 - blur * .5), d);
        float rim = smoothstep(rad * .7, rad * .97, d) * disc;
        float breathe = .62 + .38 * sin(t * (.25 + s * .4) + i * 2.1);
        c += pal[i % 6] * (disc * .40 + rim * .26) * breathe;
    }
    return c;
}
static float3 beads(float2 uv, float asp, float t, float n, float amt) { // xy: how the drop bends what's behind; z: its edge
    float2 g = uv * float2(asp, 1.) * n, id = floor(g), f = fract(g) - .5;
    float2 r = h2(id + n); float life = fract(t * (.03 + r.x * .05) + r.y);
    float2 d = f - (r - .5) * .6; float rad = (.05 + .20 * h1(id * 1.7 + n)) * smoothstep(0., .12, life) * smoothstep(1., .7, life);
    if (h1(id + 7.3) > amt || rad < .01) return float3(0);
    float l = length(d * float2(1., .88)) / rad; if (l > 1.) return float3(0);
    return float3(d / rad * (1. - l * .3), 1. - smoothstep(.75, 1., l));
}
static float3 runs(float2 uv, float asp, float t, float cols, float amt) {
    float2 g = float2(uv.x * asp * cols, uv.y * 1.6); float id = floor(g.x), x = fract(g.x) - .5;
    float r = h1(float2(id, cols)); if (r > amt) return float3(0);
    float sp = .10 + .12 * h1(float2(id, 2.)); float y = fract(g.y - t * sp - r * 9.);
    float row = floor(g.y - t * sp - r * 9.); float ox = (h1(float2(id, row)) - .5) * .5 + sin(uv.y * 26. + r * 40.) * .035;
    float2 d = float2(x - ox, (y - .82) * cols / 1.6); float rad = .10 + .06 * r; float l = length(d * float2(1., .8)) / rad;
    float3 o = l < 1. ? float3(d / rad, 1. - smoothstep(.8, 1., l)) : float3(0);
    float tr = smoothstep(.045, .01, abs(x - ox)) * smoothstep(.15, .8, y) * step(y, .82);
    return o + float3((x - ox) * 5. * tr, 0, tr * .35);
}
static float3 rain(float2 uv, float asp, float t, float w) {
    float3 a = beads(uv, asp, t, 30., .42 + w * .3) , b = beads(uv + 3.3, asp, t * 1.3, 17., .30 + w * .3), c = runs(uv, asp, t * (1. + w * .4), 7., .34 + w * .45);
    float3 d = a.z > b.z ? a : b; if (c.z > d.z) d = c;
    float3 back = city(uv, asp, t, .25);
    float3 through = city(clamp(uv - d.xy * float2(.10, .17), 0., 1.), asp, t, 0.) * 1.5 + float3(.022,.032,.055);
    through += float3(.75,.84,1.) * smoothstep(.55, 1., dot(normalize(d.xy + 1e-4), normalize(float2(-.45,-1.)))) * length(d.xy) * .34;
    float3 col = mix(back, through, clamp(d.z, 0., 1.));
    for (int k = 0; k < 3; k++) { // streaks outside the glass
        float n = 26. + k * 17., sp = 2.1 + k * .7; float2 q = float2(uv.x * asp + uv.y * .10, uv.y); float ci = floor(q.x * n);
        float rr = h1(float2(ci, k)); float yy = fract(q.y * .9 - t * sp * (.7 + rr * .5) - rr * 7.); float on = step(rr, .16 + w * .42);
        col += float3(.62,.74,1.) * on * smoothstep(.10, .0, abs(fract(q.x * n) - .5)) * smoothstep(0., .06, yy) * smoothstep(.16, .06, yy) * (.09 + .10 * w);
    }
    return col;
}
// ---- Fireflies: the edge of a wood, a low moon.
static float ridge(float x, float s, float a) { return fbm(float2(x * s, a)) ; }
static float pines(float2 uv, float asp, float n, float base, float ht, float seed) {
    float m = 0.; for (int k = -1; k <= 1; k++) { float g = uv.x * asp * n + seed; float id = floor(g) + k; float r = h1(float2(id, seed));
        float cx = (id + .5 + (r - .5) * .7 - seed) / (asp * n); float H = ht * (.55 + .6 * h1(float2(id, seed + 4.))); float top = base - H; float ty = (uv.y - top) / H;
        if (ty > 0.) { float tier = fract(ty * (7. + r * 4.)); float wdt = H * .23 * pow(ty, .85) * (.62 + .46 * tier) ; wdt += (h1(floor(uv * float2(420., 300.))) - .5) * .004; m = max(m, step(abs((uv.x - cx) * asp), wdt)); } }
    return max(m, step(base, uv.y));
}
static float3 fireflies(float2 uv, float asp, float t, float w) {
    float3 c = mix(float3(.026,.060,.070), float3(.075,.165,.130), smoothstep(0., .75, uv.y));
    float2 mp = (uv - float2(.80, .172)) * float2(asp, 1.); float md = length(mp);
    c += float3(.91,.89,.72) * (.24 * exp(-md * 9.) + .10 * exp(-md * 2.8));
    float disc = smoothstep(.0365, .0345, md); c = mix(c, float3(.96,.93,.82) * (.84 + .2 * fbm(mp * 42.)), disc);
    float2 sg = floor(uv * float2(asp, 1.) * 62.); float sr = h1(sg); float2 sf = fract(uv * float2(asp, 1.) * 62.) - .5 - (h2(sg) - .5) * .6;
    c += float3(1,.97,.90) * step(.965, sr) * smoothstep(.09, .0, length(sf)) * (.35 + .3 * sin(t * (.5 + sr) + sr * 90.)) * smoothstep(.55, .05, uv.y) * (1. - disc);
    float mist = fbm(float2(uv.x * 2.2 - t * .012, uv.y * 5. + t * .006));
    c = mix(c, float3(.060,.125,.108), pines(uv, asp, 7., .70 + .03 * ridge(uv.x, 3., 1.), .28, 11.) * .9);
    c += float3(.30,.44,.36) * smoothstep(.16, 0., abs(uv.y - .66)) * mist * .26;
    c = mix(c, float3(.034,.075,.066), pines(uv, asp, 4.6, .82, .36, 31.));
    c += float3(.26,.40,.32) * smoothstep(.13, 0., abs(uv.y - .80)) * mist * .20;
    c = mix(c, float3(.015,.036,.032), pines(uv, asp, 2.6, .965, .50, 53.));
    for (int i = 0; i < 26; i++) { float r = h1(float2(i, 5.)); float on = i < 11 ? 1. : smoothstep((i - 11) / 15. , (i - 11) / 15. + .12, w); if (on <= 0.) continue;
        float2 q = h2(float2(i, 1.3)); q = float2(q.x, .34 + q.y * .58); float s = .22 + r * .3; q += float2(sin(t * s + i) + .5 * sin(t * s * 2.3 + i * 3.), cos(t * s * .9 + i * 2.)) * float2(.075, .034);
        float bl = pow(.5 + .5 * sin(t * (.7 + r) + i * 1.9), 3.); float d = length((uv - q) * float2(asp, 1.));
        c += on * bl * (float3(.80,.95,.34) * .0011 / (d * d + .0011) * .42 + float3(1.,1.,.76) * smoothstep(.0044, .0015, d)); }
    return c;
}
// ---- Orbit: a planet's limb, a moon, stars.
static float3 orbit(float2 uv, float asp, float t, float w) {
    float2 q = (uv - .5) * float2(asp, 1.); float3 c = mix(float3(.018,.022,.052), float3(.038,.045,.105), uv.y);
    float neb = fbm(q * 2.6 + float2(t * .004, 3.)); c += float3(.27,.17,.52) * pow(neb, 2.6) * .62 * smoothstep(.9, 0., length(q - float2(-.18,-.28))); c += float3(.09,.23,.45) * pow(fbm(q * 3.4 + 9.), 3.) * .7;
    for (int k = 0; k < 3; k++) { float n = 34. + k * 26.; float2 g = q * n + k * 7.; float2 id = floor(g); float r = h1(id + k); if (r > .90) { float2 f = fract(g) - .5 - (h2(id) - .5) * .7;
        float tw = .55 + .45 * sin(t * (.6 + r * 2.) + r * 200.); c += mix(float3(1,.96,.9), float3(.78,.85,1.), h1(id + 3.)) * smoothstep(.10, .0, length(f)) * tw * (r - .88) * 7.; } }
    float2 pc = float2(.27, -.47); float R = .30; float2 pd = q - pc; float d = length(pd);
    c += float3(.40,.53,1.) * exp(-max(d - R, 0.) * 17.) * .42 * smoothstep(-.4, .8, dot(pd / d, normalize(float2(-1.,.55))));
    if (d < R) { float z = sqrt(R * R - d * d); float3 n = float3(pd, z) / R; float lit = clamp(dot(n, normalize(float3(-.74,.50,.34))), 0., 1.);
        float2 s = float2(n.x * .9 + t * .004, n.y * 1.0); float b = fbm(float2(s.x * 1.4 + s.y, s.y * 7. - s.x * 2.6 + fbm(s * 5.) * 1.3)); 
        float3 surf = mix(float3(.085,.11,.36), float3(.33,.36,.80), smoothstep(.28, .72, b)); surf = mix(surf, float3(.63,.56,.93), smoothstep(.62, .86, b) * .5);
        c = surf * pow(lit, .82) * 1.02 + float3(.012,.014,.04); c += float3(.50,.64,1.) * pow(1. - n.z, 3.6) * lit * 1.15; c = mix(c, c + float3(.45,.55,1.) * .5, smoothstep(R * .994, R, d) * lit); }
    float a = 2.84 + sin(t * .035) * .09; float2 m = q - (pc + float2(cos(a), sin(a)) * float2(.44, .40)); float mr = .017; float ml = length(m);
    if (ml < mr) { float3 n = float3(m, sqrt(mr * mr - ml * ml)) / mr; float l = clamp(dot(n, normalize(float3(-.74,.50,.42))), 0., 1.); c = float3(.86,.84,.92) * (.05 + l) * (.74 + .45 * fbm(m * 120.)); }
    float ph = fract(t / 9.); float2 cp = float2(-.5 + ph * 2.6, -.40 + ph * .42) * float2(asp + .3, 1.); float2 cd = q - cp; float2 dir = normalize(float2(2.6 * (asp + .3), .42)); float al = -dot(cd, dir), pe = abs(cd.x * dir.y - cd.y * dir.x);
    c += w * step(ph, .5) * float3(.80,.87,1.) * (smoothstep(.0, .02, al) * exp(-al * 9.) * smoothstep(.0045, 0., pe) + .000025 / (dot(cd, cd) + .00002));
    return c;
}
// ---- Bloom: slow washes of colour.
static float3 bloom(float2 uv, float asp, float t, float w, bool dark) {
    float2 q = uv * float2(asp, 1.); float s = t * (.045 + .03 * w);
    float2 k = q + .28 * float2(fbm(q * 1.7 + s), fbm(q * 1.7 + 5. - s)); 
    float3 c = dark ? float3(.052,.045,.080) : float3(.975,.960,.970);
    const float3 D[5] = { float3(.42,.17,.50), float3(.13,.27,.55), float3(.07,.38,.36), float3(.50,.18,.26), float3(.26,.18,.60) };
    const float3 L[5] = { float3(1.,.74,.68), float3(.82,.75,1.), float3(.70,.92,.85), float3(1.,.87,.62), float3(.73,.84,1.) };
    const float2 P[5] = { float2(.05,.04), float2(.95,.12), float2(.0,.72), float2(1.,.62), float2(.5,1.05) };
    for (int i = 0; i < 5; i++) { float2 p = P[i] + float2(sin(s * 1.7 + i * 2.), cos(s * 1.3 + i * 1.6)) * .13; float d = length(k - p * float2(asp, 1.) - .12); float a = exp(-d * d * 7.5) * (i == 4 ? .45 + .55 * w : .85);
        c = dark ? c + D[i] * a * .62 : mix(c, L[i], a * .85); }
    return c;
}
// ---- Komorebi: sun through leaves, on a wall.
static float3 komorebi(float2 uv, float asp, float t, float w) {
    float2 q = uv * float2(asp, 1.); float sway = sin(t * .45) * .5 + sin(t * .19 + 1.) * .5; float g = .018 + .022 * w; q += float2(sway * g, sin(t * .37) * g * .6) * (1.2 - uv.y);
    q = float2x2(.90, .43, -.43, .90) * q;
    float a = 0., b = 0.; 
    for (int k = 0; k < 2; k++) { float n = k == 0 ? 7. : 11.; float2 gq = q * float2(n, n * .62) + k * 4.7; float2 id = floor(gq); 
        for (int y = -1; y <= 1; y++) for (int x = -1; x <= 1; x++) { float2 j = id + float2(x, y); float2 r = h2(j + k * 13.); if (r.x > .74) continue; float2 d = gq - j - .5 - (r - .5) * .9; float an = (r.y - .5) * 2.6 + sin(t * (.5 + r.x) + r.y * 9.) * .07 * (1. + w); d = float2x2(cos(an), sin(an), -sin(an), cos(an)) * d; 
            float lf = length(d * float2(2.0, .92)) + abs(d.y) * d.y * .22; float sh = smoothstep(.62, k == 0 ? .30 : .46, lf); if (k == 0) a = max(a, sh); else b = max(b, sh); } }
    float dens = smoothstep(.98, .08, uv.y + (uv.x - .5) * .34 + (fbm(q * 2.) - .5) * .5);
    float shade = clamp(max(a * .8, b) * dens + dens * .16, 0., 1.);
    float3 wall = mix(float3(1.,.968,.900), float3(.962,.918,.850), uv.y) + (fbm(uv * float2(240., 420.)) - .5) * .012; float3 sha = float3(.760,.742,.655);
    float3 c = mix(wall, sha, shade * .74); c += float3(.10,.055,-.01) * (1. - shade) * dens * .55; return c;
}
fragment float4 frg(V in [[stage_in]], constant U& u [[buffer(0)]]) {
    float2 uv = in.pos.xy / u.res; float asp = u.res.x / u.res.y; float3 c;
    switch (u.kind) { case 1: c = rain(uv, asp, u.time, u.work); break; case 2: c = fireflies(uv, asp, u.time, u.work); break; case 3: c = orbit(uv, asp, u.time, u.work); break; case 4: c = bloom(uv, asp, u.time, u.work, u.dark != 0); break; default: c = komorebi(uv, asp, u.time, u.work); }
    c += (h1(in.pos.xy) - .5) / 255.; return float4(saturate(c), 1);
}
"""

/// Draws the scenes on a thread of its own: waiting for the GPU there never holds up a scroll or a push. Of the screens'
/// grounds only the newest in the window is drawn; the one it slides over keeps its last picture.
private final class Stage: @unchecked Sendable {
    static let shared = Stage()
    final class Spot: @unchecked Sendable {
        let layer: CAMetalLayer, ground: Bool
        var kind = SceneKind.none, dark = true, still = false, dirty = true, size = CGSize.zero
        /// Told once it has a picture.
        var shown: (@MainActor @Sendable () -> Void)?
        init(_ l: CAMetalLayer, ground: Bool) { layer = l; self.ground = ground }
    }
    let device = MTLCreateSystemDefaultDevice()
    private lazy var queue = device?.makeCommandQueue()
    private var pipeline: MTLRenderPipelineState?
    private let lock = NSLock()
    private var spots: [Spot] = [], work: Float = 0, level: Float = 0, away = false
    private var link: CADisplayLink?, loop: CFRunLoop?

    private init() {
        let t = Thread { [self] in
            pipeline = compile()
            let l = CADisplayLink(target: self, selector: #selector(tick)); l.preferredFrameRateRange = .init(minimum: 24, maximum: 30, preferred: 30)
            l.add(to: .current, forMode: .common)
            lock.lock(); link = l; loop = CFRunLoopGetCurrent(); lock.unlock()
            rest(); CFRunLoopRun()
        }
        t.name = "scenes"; t.qualityOfService = .userInitiated; t.start()
        let n = NotificationCenter.default
        // Nothing may be drawn in the background.
        n.addObserver(forName: UIApplication.didEnterBackgroundNotification, object: nil, queue: nil) { [self] _ in change { away = true } }
        n.addObserver(forName: UIApplication.willEnterForegroundNotification, object: nil, queue: nil) { [self] _ in change { away = false } }
    }
    private func compile() -> MTLRenderPipelineState? {
        guard let device else { return nil }
        do {
            let lib = try device.makeLibrary(source: shaderSource, options: nil)
            let d = MTLRenderPipelineDescriptor()
            d.vertexFunction = lib.makeFunction(name: "vtx"); d.fragmentFunction = lib.makeFunction(name: "frg")
            d.colorAttachments[0].pixelFormat = .bgra8Unorm
            return try device.makeRenderPipelineState(descriptor: d)
        } catch { print("scene shader: \(error)"); return nil }
    }

    /// Changes what's drawn, and stops the clock while nothing is.
    func change(_ f: () -> Void) {
        lock.lock(); f(); let l = loop; lock.unlock()
        if let l { CFRunLoopPerformBlock(l, CFRunLoopMode.commonModes.rawValue) { [self] in rest() }; CFRunLoopWakeUp(l) }
    }
    func enter(_ s: Spot) { change { spots.removeAll { $0 === s }; s.dirty = true; spots.append(s) } }
    func leave(_ s: Spot) { change { spots.removeAll { $0 === s } } }
    func busy(_ w: Float) { lock.lock(); work = w; lock.unlock() }
    private func due() -> [Spot] {
        if away || pipeline == nil || queue == nil { return [] }
        let top = spots.last { $0.ground }
        return spots.filter { (!$0.ground || $0 === top) && $0.size.width > 0 && $0.kind != .none && (!$0.still || $0.dirty) }
    }
    private func rest() { lock.lock(); let idle = due().isEmpty; lock.unlock(); link?.isPaused = idle }

    @objc private func tick() {
        lock.lock()
        level += (work - level) * 0.03
        let now = due(), w = level
        let jobs = now.map { s in s.dirty = false; return (s, s.kind, s.dark, s.size) }
        lock.unlock()
        if jobs.isEmpty { rest(); return }
        for (s, kind, dark, size) in jobs { autoreleasepool { if !draw(s, kind, dark, size, w) { lock.lock(); s.dirty = true; lock.unlock() } } }
    }
    /// Whether it was: with no picture to draw into, it is again.
    private func draw(_ s: Spot, _ kind: SceneKind, _ dark: Bool, _ size: CGSize, _ work: Float) -> Bool {
        if s.layer.drawableSize != size { s.layer.drawableSize = size }
        guard let pipeline, let drawable = s.layer.nextDrawable(), let buf = queue?.makeCommandBuffer() else { return false }
        let pass = MTLRenderPassDescriptor(); pass.colorAttachments[0].texture = drawable.texture; pass.colorAttachments[0].loadAction = .dontCare; pass.colorAttachments[0].storeAction = .store
        guard let enc = buf.makeRenderCommandEncoder(descriptor: pass) else { return false }
        var u = Uniforms(res: .init(Float(drawable.texture.width), Float(drawable.texture.height)), time: Float(CACurrentMediaTime().truncatingRemainder(dividingBy: 3600)), work: work, kind: Int32(kind.rawValue), dark: dark ? 1 : 0)
        enc.setRenderPipelineState(pipeline)
        enc.setFragmentBytes(&u, length: MemoryLayout<Uniforms>.stride, index: 0)
        enc.drawPrimitives(type: .triangle, vertexStart: 0, vertexCount: 3)
        enc.endEncoding()
        buf.present(drawable); buf.commit()
        lock.lock(); let tell = s.shown; s.shown = nil; lock.unlock()
        if let tell { DispatchQueue.main.async { MainActor.assumeIsolated { tell() } } }
        return true
    }
}

private struct Uniforms { var res: SIMD2<Float>; var time: Float; var work: Float; var kind: Int32; var dark: Int32 }

struct SceneView: UIViewRepresentable {
    var kind: SceneKind
    var dark: Bool
    /// Pixels to a point: few, since what's drawn is soft and lies under a veil.
    var scale: CGFloat
    /// A screen's ground, of which one is drawn at a time; otherwise a small picture of it.
    var ground = true
    var still = false

    final class Surface: UIView {
        override class var layerClass: AnyClass { CAMetalLayer.self }
        fileprivate private(set) var spot: Stage.Spot!
        var scale: CGFloat = 1 { didSet { if scale != oldValue { setNeedsLayout() } } }
        init(ground: Bool) {
            super.init(frame: .zero)
            let l = layer as! CAMetalLayer
            l.device = Stage.shared.device; l.pixelFormat = .bgra8Unorm; l.framebufferOnly = true; l.isOpaque = true
            isUserInteractionEnabled = false; alpha = 0
            spot = Stage.Spot(l, ground: ground)
            // The plain ground shows until there's a picture.
            spot.shown = { [weak self] in UIView.animate(withDuration: 0.35) { self?.alpha = 1 } }
        }
        required init?(coder: NSCoder) { nil }
        override func didMoveToWindow() { super.didMoveToWindow(); if window == nil { Stage.shared.leave(spot) } else { Stage.shared.enter(spot) } }
        override func layoutSubviews() {
            super.layoutSubviews()
            let s = CGSize(width: (bounds.width * scale).rounded(), height: (bounds.height * scale).rounded())
            Stage.shared.change { if spot.size != s { spot.size = s; spot.dirty = true } }
        }
        func set(_ kind: SceneKind, dark: Bool, still: Bool) { Stage.shared.change { if spot.kind != kind || spot.dark != dark || spot.still != still { spot.kind = kind; spot.dark = dark; spot.still = still; spot.dirty = true } } }
    }
    func makeUIView(context: Context) -> Surface { Surface(ground: ground) }
    func updateUIView(_ v: Surface, context: Context) { v.scale = scale; v.set(kind, dark: dark, still: still) }
    static func dismantleUIView(_ v: Surface, coordinator: ()) { Stage.shared.leave(v.spot) }
}

/// A screen's ground: the theme's scene under a veil that keeps its text readable, or the plain colour.
struct Ground: View {
    enum Veil { case home, open, reading }
    var veil: Veil
    @Environment(\.p) private var p
    @Environment(Store.self) private var store
    @Environment(\.accessibilityReduceMotion) private var calm
    @Environment(\.accessibilityReduceTransparency) private var solid
    /// How wide it is: by that, which way the phone is held (nothing says when the screen's own height changes).
    @State private var wide: CGFloat?
    private var tall: CGFloat { let b = UIScreen.main.bounds, short = min(b.width, b.height), long = max(b.width, b.height); return wide.map { $0 > short + 1 ? short : long } ?? b.height }
    var body: some View {
        // The whole screen's, whatever the keyboard leaves: a scene doesn't squash when it comes up, nor move.
        p.ground.overlay(alignment: .top) { drawn.frame(height: tall + 60) }
            .ignoresSafeArea()
            .onGeometryChange(for: CGFloat.self) { $0.size.width } action: { wide = $0 }
    }
    private var drawn: some View {
        ZStack {
            p.ground
            if p.scene != .none, !solid {
                SceneView(kind: p.scene, dark: p.dark, scale: veil == .reading ? 0.7 : 1, still: calm).onChange(of: store.busy, initial: true) { _, w in Stage.shared.busy(Float(w)) }
                let g = p.ground
                switch veil {
                case .open: LinearGradient(stops: [.init(color: g.opacity(0), location: 0), .init(color: g.opacity(p.dark ? 0.06 : 0.1), location: 0.19), .init(color: g.opacity(p.dark ? 0.7 : 0.62), location: 0.36), .init(color: g.opacity(0.76), location: 1)], startPoint: .top, endPoint: .bottom)
                case .home: LinearGradient(stops: [.init(color: g.opacity(p.dark ? 0.3 : 0.25), location: 0), .init(color: g.opacity(0.66), location: 0.17), .init(color: g.opacity(0.76), location: 1)], startPoint: .top, endPoint: .bottom)
                case .reading: LinearGradient(stops: [.init(color: g.opacity(0.62), location: 0), .init(color: g.opacity(0.84), location: 0.2), .init(color: g.opacity(0.84), location: 0.8), .init(color: g.opacity(0.7), location: 1)], startPoint: .top, endPoint: .bottom)
                }
            }
        }
    }
}
