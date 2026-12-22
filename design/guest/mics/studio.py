"""Rig and parts for the generic mic pictures. Every picture is rendered twice: neutral light, then only the
light that takes the source's colour, in white. relight.py --renders turns the pair into what the app loads."""
import sys
from pathlib import Path
from math import sin, cos, pi, hypot, atan2, floor
import bpy
from mathutils import Matrix, Vector

out = Path(sys.argv[sys.argv.index('--')+1]).resolve()
out.mkdir(parents=True,exist_ok=True)
bpy.ops.wm.read_factory_settings(use_empty=True)
scene = bpy.context.scene
scene.render.engine = 'CYCLES'
scene.cycles.samples = 48
scene.cycles.max_bounces = 5
scene.cycles.use_denoising = True
scene.render.resolution_x = scene.render.resolution_y = 640
scene.render.film_transparent = True
scene.world = bpy.data.worlds.new('Studio')
scene.world.color = (.1,.1,.105)
prefs = bpy.context.preferences.addons['cycles'].preferences
try:
    prefs.compute_device_type = 'OPTIX'
    prefs.refresh_devices()
    for device in prefs.devices:
        device.use = device.type == 'OPTIX'
    scene.cycles.device = 'GPU'
except TypeError:
    pass  # no optix, the cpu gives the same picture

def aim(o,at=(0,0,0)):
    o.rotation_euler = (Vector(at)-o.location).to_track_quat('-Z','Y').to_euler()

bpy.ops.object.camera_add(location=(3.6,-11,2.4))
camera = scene.camera = bpy.context.object
camera.data.type = 'ORTHO'
aim(camera)
sys.path.insert(0,str(Path(__file__).parent))
import lamps
from lamps import glows
lamps.hang(aim)

def finish(name,rgb,metal=0,rough=.4,grain=0,scale=160,glow=0,sheen=0):
    m = bpy.data.materials.new(name)
    m.use_nodes = True
    nodes,link = m.node_tree.nodes,m.node_tree.links.new
    s = nodes.get('Principled BSDF').inputs
    s['Base Color'].default_value = (*rgb,1)
    s['Metallic'].default_value,s['Roughness'].default_value = metal,rough
    s['Sheen Weight'].default_value = sheen
    s['Sheen Roughness'].default_value = .5
    if glow:
        s['Emission Color'].default_value = (1,1,1,1)
        glows.append((s['Emission Strength'],glow))
    if grain:
        noise = nodes.new('ShaderNodeTexNoise')
        noise.inputs['Scale'].default_value,noise.inputs['Detail'].default_value = scale,3
        bump = nodes.new('ShaderNodeBump')
        bump.inputs['Strength'].default_value,bump.inputs['Distance'].default_value = grain,.01
        link(nodes.new('ShaderNodeTexCoord').outputs['Object'],noise.inputs['Vector'])
        link(noise.outputs['Fac'],bump.inputs['Height'])
        link(bump.outputs['Normal'],s['Normal'])
    return m

plastic = finish('Matte plastic',(.021,.021,.023),0,.43,.05,300)
coat = finish('Powder coat',(.03,.03,.033),.35,.42,.12,380)
rubber = finish('Rubber',(.008,.008,.009),0,.72)
steel = finish('Steel',(.46,.46,.47),1,.3)
gunmetal = finish('Dark wire',(.09,.09,.095),.95,.36)
alu = finish('Brushed aluminium',(.34,.34,.35),1,.36,.05,240)
foam = finish('Foam',(.007,.007,.0075),0,1,1,120,sheen=.05)
cushion = finish('Leatherette',(.013,.013,.014),0,.55,.35,60)
glass = finish('Lens',(.004,.004,.006),0,.06)
led = finish('Light',(.05,.05,.055),0,.4,glow=1.6)

def punched(name,metal,pitch=.058,hole=.34,glow=0):
    """sheet with staggered round holes. uv is in holes, set by the loft"""
    m = finish(name,metal,.9,.38)
    m['pitch'] = pitch
    nodes,link = m.node_tree.nodes,m.node_tree.links.new
    s = nodes.get('Principled BSDF').inputs
    def op(kind,a,b=None,c=None):
        n = nodes.new('ShaderNodeMath')
        n.operation = kind
        for i,v in enumerate((a,b,c)):
            if v is None:
                continue
            if isinstance(v,(int,float)):
                n.inputs[i].default_value = v
            else:
                link(v,n.inputs[i])
        return n.outputs[0]
    uv = nodes.new('ShaderNodeSeparateXYZ')
    link(nodes.new('ShaderNodeTexCoord').outputs['UV'],uv.inputs[0])
    y = op('DIVIDE',uv.outputs['Y'],1.732)
    dists = []
    for shift in (0,.5):
        dx = op('SUBTRACT',op('FRACT',op('ADD',uv.outputs['X'],shift)),.5)
        dy = op('MULTIPLY',op('SUBTRACT',op('FRACT',op('ADD',y,shift)),.5),1.732)
        dists.append(op('SQRT',op('ADD',op('MULTIPLY',dx,dx),op('MULTIPLY',dy,dy))))
    d = op('MINIMUM',*dists)
    solid = nodes.new('ShaderNodeMapRange')
    solid.inputs[1].default_value,solid.inputs[2].default_value = hole-.035,hole+.035
    link(d,solid.inputs[0])
    mix = nodes.new('ShaderNodeMix')
    mix.data_type = 'RGBA'
    mix.inputs['A'].default_value = (.002,.002,.002,1)
    mix.inputs['B'].default_value = (*metal,1)
    link(solid.outputs[0],mix.inputs['Factor'])
    link(mix.outputs['Result'],s['Base Color'])
    link(op('MULTIPLY',solid.outputs[0],.9),s['Metallic'])
    link(op('SUBTRACT',1,op('MULTIPLY',solid.outputs[0],.62)),s['Roughness'])
    lip = nodes.new('ShaderNodeMapRange')
    lip.inputs[1].default_value,lip.inputs[2].default_value = hole-.08,hole+.1
    link(d,lip.inputs[0])
    bump = nodes.new('ShaderNodeBump')
    bump.inputs['Strength'].default_value,bump.inputs['Distance'].default_value = .8,.02
    link(lip.outputs[0],bump.inputs['Height'])
    link(bump.outputs['Normal'],s['Normal'])
    if glow:
        s['Emission Color'].default_value = (1,1,1,1)
        level = nodes.new('ShaderNodeMath')
        level.operation = 'MULTIPLY'
        link(op('SUBTRACT',1,solid.outputs[0]),level.inputs[0])
        glows.append((level.inputs[1],glow))
        link(level.outputs[0],s['Emission Strength'])
    return m

root = None
class group:
    """parts made inside hang on their own pivot, so a capsule tilts without its stand"""
    def __init__(self,at=(0,0,0),turn=(0,0,0)):
        self.at,self.turn = at,turn
    def __enter__(self):
        global root
        self.up = root
        bpy.ops.object.empty_add()
        o = root = bpy.context.object
        o.parent = self.up
        o.location,o.rotation_euler = self.at,self.turn
        return o
    def __exit__(self,*_):
        global root
        root = self.up

def attach(o,mat):
    o.parent = root
    o.data.materials.append(mat)
    return o

def outline(w,d,c,n=20):
    # corner centre and normal per point, an inset only shortens the normal. starts at the back, where the uv seam hides
    pts = []
    for q,(sx,sy) in enumerate([(-1,1),(-1,-1),(1,-1),(1,1)]):
        for i in range(n+1):
            a = (q+1+i/n)*pi/2
            pts.append((Vector((sx*(w/2-c),sy*(d/2-c))),Vector((cos(a),sin(a)))))
    # a full round has no straight sides, the doubled points there shade as a seam
    return [p for p,q in zip(pts,pts[-1:]+pts[:-1]) if ((p[0]+p[1]*c)-(q[0]+q[1]*c)).length>1e-5]

def skin(rows,mat,caps=True):
    n = len(rows[0])
    faces = [(r*n+j,r*n+(j+1)%n,(r+1)*n+(j+1)%n,(r+1)*n+j) for r in range(len(rows)-1) for j in range(n)]
    walls = len(faces)
    if caps:
        faces += [tuple(reversed(range(n))),tuple(range((len(rows)-1)*n,len(rows)*n))]
    mesh = bpy.data.meshes.new('Skin')
    mesh.from_pydata([v for row in rows for v in row],[],faces)
    pitch = mat.get('pitch')
    if pitch:
        # one hole per unit. the widest row decides how many go around, so they close at the seam
        widest = max(rows,key=lambda r:sum((Vector(a)-Vector(b)).length for a,b in zip(r,r[1:]+r[:1])))
        run = [0]
        for a,b in zip(widest,widest[1:]+widest[:1]):
            run.append(run[-1]+(Vector(b)-Vector(a)).length)
        around = round(run[-1]/pitch)
        up = [0]
        for a,b in zip(rows,rows[1:]):
            up.append(up[-1]+max((Vector(p)-Vector(q)).length for p,q in zip(a,b))/pitch)
        uv = mesh.uv_layers.new().data
        for f in mesh.polygons:
            for k,loop in enumerate(f.loop_indices):
                if f.index < walls:
                    r,j = divmod(f.index,n)
                    j += k in (1,2)
                    r += k in (2,3)
                    uv[loop].uv = (run[j]/run[-1]*around,up[r])
                else:
                    x,y,_ = mesh.vertices[mesh.loops[loop].vertex_index].co
                    uv[loop].uv = (x/pitch,y/pitch)
    for f in mesh.polygons:
        f.use_smooth = True
    o = bpy.data.objects.new('Skin',mesh)
    scene.collection.objects.link(o)
    return attach(o,mat)

def slab(z0,z1,w,d,c,mat,top=.03,bottom=.03):
    shape = outline(w,d,c)
    rows = []
    for level,e,sign in ((z0,bottom,-1),(z1,top,1)):
        steps = [i*pi/24 for i in range(13)]
        for a in (reversed(steps) if sign<0 else steps):
            r = c-e*(1-cos(a))
            rows.append([(*(b+n*max(r,.001)),level-sign*e*(1-sin(a))) for b,n in shape])
    return skin(rows,mat)

def loft(sections,mat):
    # sections are (z, width, depth, corner)
    return skin([[(*(b+n*c),z) for b,n in outline(w,d,c)] for z,w,d,c in sections],mat)

def lathe(profile,mat,steps=128):
    return skin([[(-r*sin(j*2*pi/steps),r*cos(j*2*pi/steps),z) for j in range(steps)] for r,z in profile],mat)

def rounded(profile,e=.02):
    """softens every inner corner of a lathe profile"""
    pts = [Vector(p) for p in profile]
    res = [pts[0]]
    for a,b,c in zip(pts,pts[1:],pts[2:]):
        u,v = (a-b),(c-b)
        k = min(e,u.length*.45,v.length*.45)
        p,q = b+u.normalized()*k,b+v.normalized()*k
        res += [p.lerp(b,t).lerp(b.lerp(q,t),t) for t in (0,.25,.5,.75,1)]
    return [tuple(p) for p in res+[pts[-1]]]

def rim(w,h,c,border,depth,mat,e=.03):
    # an open frame, no plate behind it
    rows = []
    for inset,z in [(0,-depth/2+e),(0,depth/2-e),(e,depth/2),(border-e,depth/2),(border,depth/2-e),(border,-depth/2+e),(border-e,-depth/2),(e,-depth/2)]:
        rows.append([(*(b+n*(c-inset)),z) for b,n in outline(w,h,c)])
    return skin(rows+rows[:1],mat,False)

def rod(r,h,mat,at=(0,0,0),axis='z',e=.015):
    e = min(e,r*.5,h*.45)
    o = lathe([(.001,-h/2),(r-e,-h/2)]+[(r-e+e*sin(a),-h/2+e-e*cos(a)) for a in (pi/6,pi/3,pi/2)]
              +[(r-e+e*cos(a),h/2-e+e*sin(a)) for a in (0,pi/6,pi/3,pi/2)]+[(.001,h/2)],mat,64)
    o.location = at
    if not isinstance(axis,str):
        o.rotation_euler = Vector(axis).to_track_quat('Z','Y').to_euler()
    elif axis != 'z':
        o.rotation_euler = (pi/2,0,0) if axis=='y' else (0,pi/2,0)
    return o

def wires(lines,r,mat):
    curve = bpy.data.curves.new('Wire','CURVE')
    curve.dimensions,curve.bevel_depth,curve.bevel_resolution = '3D',r,2
    curve.use_fill_caps = True
    for line in lines:
        sp = curve.splines.new('POLY')
        sp.points.add(len(line)-1)
        for p,xyz in zip(sp.points,line):
            p.co = (*xyz,1)
    o = bpy.data.objects.new('Wire',curve)
    scene.collection.objects.link(o)
    return attach(o,mat)

def bend(points,n=10):
    """catmull rom through the points, for cables and booms"""
    p = [Vector(x) for x in points]
    p = [2*p[0]-p[1]]+p+[2*p[-1]-p[-2]]
    return [tuple(.5*((2*b)+(c-a)*t+(2*a-5*b+4*c-d)*t*t+(3*b-a-3*c+d)*t**3))
            for a,b,c,d in zip(p,p[1:],p[2:],p[3:]) for t in [i/n for i in range(n)]]+[tuple(p[-2])]

def ring(z,r,w,mat):
    wires([[(r*cos(a*pi/48),r*sin(a*pi/48),z) for a in range(97)]],w,mat)

def halo(x,z,y,r,mat,w=.012):
    wires([[(x+r*cos(a*pi/32),y,z+r*sin(a*pi/32)) for a in range(65)]],w,mat)

def dome_point(a,b,r):
    # concentric square to disc, equal area, so the squares of the mesh stay even over the dome
    if a == b == 0:
        return Vector((0,0,r))
    if abs(a) > abs(b):
        q,phi = a,pi/4*b/a
    else:
        q,phi = b,pi/2-pi/4*a/b
    k = abs(q)*2**.5/2*(2-q*q)**.5*2**.5
    sign = 1 if q>0 else -1
    k = min(k,1)
    return Vector((sign*k*cos(phi),sign*k*sin(phi),max(0,1-q*q)))*r

def mesh_dome(z,r,mat,n=17,wire=.0085,wall=0,flip=False):
    """woven square mesh over a half ball, running on down a wall of the same radius"""
    lift = wire*.95
    lines = []
    steps = n*6
    turn = Matrix.Rotation(.3,3,'Z')
    s = -1 if flip else 1
    for axis in (0,1):
        for i in range(n):
            u = (i+.5)/n*2-1
            line = []
            for k in range(steps+1):
                v = k/steps*2-1
                over = cos((v+1)/2*n*pi)*(1 if (i+axis)%2 else -1)
                p = dome_point(*((u,v) if axis==0 else (v,u)),r)
                p = turn @ (p*(1+lift*over/r))
                line.append((p.x,p.y,z+s*p.z))
            lines.append(line)
    if wall:
        count = 4*n
        gap = 2*pi*r/count
        levels = round(wall/gap)
        for i in range(count):
            a = 2*pi*(i+.5)/count-pi/4+.3
            lines.append([((r+lift*cos(k/4*pi)*(1 if i%2 else -1))*cos(a),(r+lift*cos(k/4*pi)*(1 if i%2 else -1))*sin(a),z-s*wall*k/(4*levels)) for k in range(4*levels+1)])
        for j in range(levels):
            lines.append([((r-lift*cos(k/4*pi)*(1 if j%2 else -1))*cos(a0),(r-lift*cos(k/4*pi)*(1 if j%2 else -1))*sin(a0),z-s*wall*(j+.5)/levels)
                          for k in range(count*4+1) for a0 in [2*pi*(k/4+.5)/count-pi/4+.3]])
    wires(lines,wire,mat)

def mesh_wall(z0,z1,w,d,c,mat,pitch=.055,wire=.0085):
    """woven square mesh around a rounded rectangle"""
    shape = [b+n*c for b,n in outline(w,d,c,24)]
    normals = [n for b,n in outline(w,d,c,24)]
    run = [0]
    for a,b in zip(shape,shape[1:]+shape[:1]):
        run.append(run[-1]+(b-a).length)
    count = 2*round(run[-1]/pitch/2)
    levels = round((z1-z0)/pitch)
    lift = wire*.95
    def at(s,k):
        s = s%run[-1]
        i = max(j for j in range(len(shape)) if run[j]<=s)
        f = (s-run[i])/max(run[i+1]-run[i],1e-9)
        j = (i+1)%len(shape)
        return shape[i].lerp(shape[j],f)+normals[i].lerp(normals[j],f)*k
    lines = []
    for i in range(count):
        lines.append([(*at(run[-1]*(i+.5)/count,lift*cos(k/4*pi)*(1 if i%2 else -1)),z0+(z1-z0)*k/(4*levels)) for k in range(4*levels+1)])
    for j in range(levels):
        lines.append([(*at(run[-1]*(k/4+.5)/count,-lift*cos(k/4*pi)*(1 if j%2 else -1)),z0+(z1-z0)*(j+.5)/levels) for k in range(count*4+1)])
    wires(lines,wire,mat)

def strap(points,across,mat,thick=.06,edge=.012):
    across = Vector(across)
    mesh = bpy.data.meshes.new('Strap')
    mesh.from_pydata([Vector(p)+s*across for p in points for s in (-1,1)],[],[(j,j+1,j+3,j+2) for j in range(0,len(points)*2-2,2)])
    o = bpy.data.objects.new('Strap',mesh)
    scene.collection.objects.link(o)
    for f in mesh.polygons:
        f.use_smooth = True
    solid = o.modifiers.new('Thickness','SOLIDIFY')
    solid.thickness,solid.offset = thick,0
    soft = o.modifiers.new('Edge','BEVEL')
    soft.width,soft.segments = edge,3
    o.modifiers.new('Normals','WEIGHTED_NORMAL')
    return attach(o,mat)

def fork(w,z,bottom,mat,width=.13,r=.25,thick=.06):
    pts = [(-w,0,z)]
    for side in (-1,1):
        for i in range(17):
            a = (i if side<0 else 16-i)*pi/32
            pts.append((side*(w-r+r*cos(a)),0,bottom+r-r*sin(a)))
    strap(pts+[(w,0,z)],(0,width,0),mat,thick)

def bolt(x,z,r,mat,depth=.14):
    # knurled side screw
    side = 1 if x>0 else -1
    rod(r,depth,mat,(x,0,z),'x',.02)
    for k in range(28):
        a = k*pi/14
        rod(.011,depth*.62,mat,(x,r*cos(a),z+r*sin(a)),'x')
    rod(r*.62,.02,gunmetal,(x+side*depth/2,0,z),'x',.006)

def dial(x,z,y,r,mat,depth=.09):
    rod(r+.022,.02,rubber,(x,y,z),'y')
    rod(r,depth,mat,(x,y-depth/2,z),'y',.022)
    for k in range(36):
        a = k*pi/18
        rod(.006,depth*.6,mat,(x+r*cos(a),y-depth*.45,z+r*sin(a)),'y')
    rod(.011,.012,steel,(x,y-depth-.002,z+r*.62),'y')

def foot(z,r,h,mat,neck=None):
    lathe(rounded([(.001,z),(r*.97,z),(r,z+.025),(r,z+h*.7),(r-.03,z+h),(.16,z+h+.02),(.13,z+h+.05),(.001,z+h+.05)],.018),mat)
    lathe([(r*.9,z-.02),(r*.9,z+.005)],rubber)
    if neck:
        rod(neck[0],neck[1]-z-h,mat,(0,0,(neck[1]+z+h)/2))

def lying(pitch=.12,below=False):
    # +z is the front of a mic modelled upright. returns which way is up for what holds it
    across = Vector((.837,-.547,0)).normalized()
    axis = Vector((across.y,-across.x,pitch)).normalized()
    turn = Matrix((across,axis.cross(across),axis)).transposed()
    root.rotation_euler = turn.to_euler()
    back = turn.transposed()
    return back @ Vector((0,0,-1 if below else 1)),back @ Vector((across.y,-across.x,0))

def shoot(name):
    # frame what the camera sees, stands and tilts included
    bpy.context.view_layer.update()
    graph = bpy.context.evaluated_depsgraph_get()
    view = camera.matrix_world.inverted()
    xs,ys = [],[]
    for o in scene.objects:
        if o.type in ('MESH','CURVE'):
            shape = o.evaluated_get(graph)
            mesh = shape.to_mesh()
            transform = view @ shape.matrix_world
            for v in mesh.vertices:
                p = transform @ v.co
                xs.append(p.x)
                ys.append(p.y)
            shape.to_mesh_clear()
    root.location -= camera.matrix_world.to_3x3() @ Vector(((min(xs)+max(xs))/2,(min(ys)+max(ys))/2,0))
    camera.data.ortho_scale = max(max(xs)-min(xs),max(ys)-min(ys))/.93
    for suffix,coloured in (('',False),('-light',True)):
        lamps.switch(scene,coloured)
        scene.render.filepath = str(out/(name+suffix+'.png'))
        bpy.ops.render.render(write_still=True)

rigged = set(scene.objects)
def picture(name,build):
    global root
    bpy.ops.object.empty_add()
    root = bpy.context.object
    build()
    shoot(name)
    for o in set(scene.objects)-rigged:
        bpy.data.objects.remove(o,do_unlink=True)
