import * as THREE from 'three';

// Post-processing materials for the journey. The pipeline (driven by
// scene-manager) is:  crossfade(A,B) → bright-pass → blur H → blur V →
// present(scene + bloom + grain). HDR bloom is what gives the whole thing a
// "rendered" cinematic feel instead of flat additive dots; grain is the
// fumadocs-style organic film noise, kept on lit content only so the black
// background stays pure black (NO dithered colour field).

const VERT = /* glsl */ `
  varying vec2 vUv;
  void main() { vUv = uv; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }
`;

const SIMPLEX = /* glsl */ `
  vec3 permute(vec3 x){ return mod(((x*34.0)+1.0)*x,289.0); }
  float snoise(vec2 v){
    const vec4 C = vec4(0.211324865405187,0.366025403784439,-0.577350269189626,0.024390243902439);
    vec2 i=floor(v+dot(v,C.yy)); vec2 x0=v-i+dot(i,C.xx);
    vec2 i1=(x0.x>x0.y)?vec2(1.0,0.0):vec2(0.0,1.0);
    vec4 x12=x0.xyxy+C.xxzz; x12.xy-=i1; i=mod(i,289.0);
    vec3 p=permute(permute(i.y+vec3(0.0,i1.y,1.0))+i.x+vec3(0.0,i1.x,1.0));
    vec3 m=max(0.5-vec3(dot(x0,x0),dot(x12.xy,x12.xy),dot(x12.zw,x12.zw)),0.0);
    m=m*m; m=m*m;
    vec3 x=2.0*fract(p*C.www)-1.0; vec3 h=abs(x)-0.5; vec3 ox=floor(x+0.5); vec3 a0=x-ox;
    m*=1.79284291400159-0.85373472095314*(a0*a0+h*h);
    vec3 g; g.x=a0.x*x0.x+h.x*x0.y; g.yz=a0.yz*x12.xz+h.yz*x12.yw;
    return 130.0*dot(m,g);
  }
`;

// 1) crossfade the two active scene targets → linear HDR
export function makeCrossfadeMaterial(): THREE.ShaderMaterial {
  return new THREE.ShaderMaterial({
    depthTest: false, depthWrite: false, blending: THREE.NoBlending,
    uniforms: { tA: { value: null }, tB: { value: null }, uMix: { value: 0 } },
    vertexShader: VERT,
    fragmentShader: /* glsl */ `
      precision highp float; varying vec2 vUv;
      uniform sampler2D tA, tB; uniform float uMix;
      void main(){
        vec3 c = texture2D(tA, vUv).rgb;
        if (uMix > 0.0001) c = mix(c, texture2D(tB, vUv).rgb, uMix);
        gl_FragColor = vec4(c, 1.0);
      }
    `,
  });
}

// 2) soft bright-pass (extract HDR highlights for bloom)
export function makeBrightMaterial(): THREE.ShaderMaterial {
  return new THREE.ShaderMaterial({
    depthTest: false, depthWrite: false, blending: THREE.NoBlending,
    uniforms: { tDiffuse: { value: null }, uThreshold: { value: 0.82 }, uKnee: { value: 0.35 } },
    vertexShader: VERT,
    fragmentShader: /* glsl */ `
      precision highp float; varying vec2 vUv;
      uniform sampler2D tDiffuse; uniform float uThreshold, uKnee;
      void main(){
        vec3 c = texture2D(tDiffuse, vUv).rgb;
        float l = max(max(c.r, c.g), c.b);
        float w = smoothstep(uThreshold, uThreshold + uKnee, l);
        gl_FragColor = vec4(c * w, 1.0);
      }
    `,
  });
}

// 3) separable 9-tap gaussian blur (run H then V)
export function makeBlurMaterial(): THREE.ShaderMaterial {
  return new THREE.ShaderMaterial({
    depthTest: false, depthWrite: false, blending: THREE.NoBlending,
    uniforms: { tDiffuse: { value: null }, uDir: { value: new THREE.Vector2(1, 0) }, uTexel: { value: new THREE.Vector2(1, 1) } },
    vertexShader: VERT,
    fragmentShader: /* glsl */ `
      precision highp float; varying vec2 vUv;
      uniform sampler2D tDiffuse; uniform vec2 uDir, uTexel;
      void main(){
        vec2 o = uDir * uTexel;
        vec3 c = texture2D(tDiffuse, vUv).rgb * 0.227027;
        c += texture2D(tDiffuse, vUv + o * 1.3846).rgb * 0.316216;
        c += texture2D(tDiffuse, vUv - o * 1.3846).rgb * 0.316216;
        c += texture2D(tDiffuse, vUv + o * 3.2308).rgb * 0.070270;
        c += texture2D(tDiffuse, vUv - o * 3.2308).rgb * 0.070270;
        gl_FragColor = vec4(c, 1.0);
      }
    `,
  });
}

// 4) present: scene + bloom → ACES tonemap → grain (on content) → vignette → sRGB
export function makePresentMaterial(): THREE.ShaderMaterial {
  return new THREE.ShaderMaterial({
    depthTest: false, depthWrite: false, blending: THREE.NoBlending, transparent: true,
    uniforms: {
      tScene: { value: null },
      tBloom: { value: null },
      uBloom: { value: 0.42 },
      uExposure: { value: 1.05 },
      uVignette: { value: 0.3 },
    },
    vertexShader: VERT,
    fragmentShader: /* glsl */ `
      precision highp float; varying vec2 vUv;
      uniform sampler2D tScene, tBloom;
      uniform float uBloom, uExposure, uVignette;
      vec3 aces(vec3 x){ const float a=2.51,b=0.03,c=2.43,d=0.59,e=0.14; return clamp((x*(a*x+b))/(x*(c*x+d)+e),0.0,1.0); }
      vec3 linToSrgb(vec3 c){ return mix(c*12.92, 1.055*pow(max(c,0.0),vec3(1.0/2.4))-0.055, step(0.0031308,c)); }
      void main(){
        vec3 scene = texture2D(tScene, vUv).rgb;
        vec3 bloom = texture2D(tBloom, vUv).rgb;
        vec3 col = aces((scene + bloom * uBloom) * uExposure);

        float vig = smoothstep(1.12, 0.34, length(vUv - 0.5));
        col *= mix(1.0, vig, uVignette);

        // alpha = content coverage → empty areas transparent so the frosted
        // backdrop shows through behind the journey.
        float cov = clamp(max(max(col.r, col.g), col.b) * 2.4, 0.0, 1.0);
        gl_FragColor = vec4(linToSrgb(col), cov);
      }
    `,
  });
}
