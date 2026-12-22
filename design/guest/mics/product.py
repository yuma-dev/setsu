"""Render the six Setsu Mix product studies. Run via render.cjs."""
import sys
from pathlib import Path
from math import sin, cos, pi, sqrt
import bpy
from mathutils import Vector

sys.path.insert(0,str(Path(__file__).parent))
from rig import (scene, camera, out, graphite, rubber, foam, pearl, silver,
                 chrome, wire, purple, red, cord, rgb)

def attach(o, mat):
    o.parent = root
    o.data.materials.append(mat)
    return o

def part(z,r,h,mat,edge=.025,x=0,y=0,axis='z',box=None):
    if box:
        bpy.ops.mesh.primitive_cube_add(size=1,location=(x,y,z))
        o = bpy.context.object
        o.dimensions = (*box,h)
        bpy.ops.object.transform_apply(location=False,rotation=False,scale=True)
    else:
        rot = (pi/2 if axis=='y' else 0,pi/2 if axis=='x' else 0,0)
        bpy.ops.mesh.primitive_cylinder_add(vertices=96,radius=r,depth=h,location=(x,y,z),rotation=rot)
        o = bpy.context.object
    for p in o.data.polygons:
        p.use_smooth = True
    mod = o.modifiers.new('Fillet','BEVEL')
    mod.width, mod.segments = edge, 12
    mod.harden_normals = True
    o.modifiers.new('Normals','WEIGHTED_NORMAL')
    return attach(o,mat)

def tube(points,r,mat):
    curve = bpy.data.curves.new('Profile','CURVE')
    curve.dimensions = '3D'
    curve.bevel_depth, curve.bevel_resolution = r, 4
    curve.use_fill_caps = True
    spline = curve.splines.new('POLY')
    spline.points.add(len(points)-1)
    for p,xyz in zip(spline.points,points):
        p.co = (*xyz,1)
    return add_curve(curve,mat)

def add_curve(curve,mat):
    obj = bpy.data.objects.new('Profile',curve)
    scene.collection.objects.link(obj)
    return attach(obj,mat)

def ring(z,r,width,mat):
    tube([(r*cos(i*pi/48),r*sin(i*pi/48),z) for i in range(97)],width,mat)

def cap_shell(z,r,h,mat,flip=False):
    # A cylinder rounded on one end only, matching the woven crown exactly.
    rim = z+h/2-r
    profile = [(r,z-h/2)] + [(r*cos(i*pi/48),rim+r*sin(i*pi/48)) for i in range(25)]
    if flip:
        profile = [(rad,2*z-level) for rad,level in reversed(profile)]
    vertices = [(rad*cos(j*pi/48),rad*sin(j*pi/48),level)
                for rad,level in profile for j in range(96)]
    faces = []
    for row in range(len(profile)-1):
        for j in range(96):
            a,b = row*96+j,row*96+(j+1)%96
            faces.append((a,b,b+96,a+96))
    mesh = bpy.data.meshes.new('Dome')
    mesh.from_pydata(vertices,[],faces)
    for polygon in mesh.polygons:
        polygon.use_smooth = True
    obj = bpy.data.objects.new('Dome',mesh)
    scene.collection.objects.link(obj)
    attach(obj,mat)

def grille(z,r,h,mat,inside,dome=False,count=34):
    # Interlaced helices over a dark or luminous core. Reduce twist near the crown.
    cap = r if dome else .08
    if dome:
        cap_shell(z-.008,r-.016,h-.016,inside)
    else:
        part(z,r-.018,h,inside,cap)
    bottom, top = z-h/2, z+h/2-cap
    curve = bpy.data.curves.new('Woven grille','CURVE')
    curve.dimensions = '3D'
    curve.bevel_depth = .0105 if dome else .0115
    curve.bevel_resolution = 1
    for direction in (-1,1):
        for j in range(count):
            sp = curve.splines.new('POLY')
            sp.points.add(63)
            for k,point in enumerate(sp.points):
                distance = (top-bottom+cap*pi/2)*k/63
                angle = max(0,(distance-(top-bottom))/cap)
                radius = r-cap*(1-cos(angle))
                a = 2*pi*j/count+direction*distance/r
                point.co = (radius*cos(a),radius*sin(a),min(bottom+distance,top)+cap*sin(angle),1)
    add_curve(curve,mat)

def base(mat, radius=.8):
    part(-1.43,radius,.06,rubber)
    part(-1.36,radius,.125,mat,.05)
    part(-1.29,radius*.92,.05,mat)
    part(-1.12,.14,.35,mat)
    part(-1.22,.19,.09,mat)

def yoke(w,z,mat):
    bottom = -.97
    pts = [(-w,0,z),(-w,0,bottom+.25)]
    for sign in (-1,1):
        for i in range(17):
            t = (i/16 if sign<0 else 1-i/16)*pi/2
            pts.append((sign*(w-.25+.25*cos(t)),0,bottom+.25-.25*sin(t)))
    pts.append((w,0,z))
    tube(pts,.075,mat)
    for sign in (-1,1):
        part(z,.126,.32,mat,x=sign*(w-.04),axis='x')
        part(z,.116,.07,mat,x=sign*(w+.13),axis='x')
        part(z,.058,.075,chrome,x=sign*(w+.138),axis='x')

def knob(z,y,r,mat):
    part(z,r+.025,.07,rubber,y=y,axis='y')
    part(z,r,.115,mat,.018,y=y-.055,axis='y')
    part(z+r*.6,0,r*.5,rubber,.003,y=y-.115,box=(.019,.008))

def suspension(z,r,h,mat):
    for end in (-1,1):
        ring(z+end*h/2,r,.041,graphite)
    for i in range(12):
        a,b = i*pi/6,(i+1)*pi/6
        side = (-1)**i
        tube([(r*cos(a),r*sin(a),z+side*h/2),(r*cos(b),r*sin(b),z-side*h/2)],.021,mat)
        part(z+side*h/2,.051,.14,graphite,x=r*cos(a),y=r*sin(a))

def tripod():
    part(-.24,.437,.67,graphite,.09)
    grille(.68,.463,1.27,wire,rgb,count=38)
    for z in (.018,1.335):
        part(z,.477,.084,graphite)
    part(1.397,.415,.052,rubber)
    part(-.32,.465,.17,graphite)
    suspension(-.25,.708,.37,rubber)
    part(-.58,.22,.21,graphite)
    part(-.74,.146,.2,graphite)
    for a in (-.57,pi+.35,1.38):
        end = (1.07*cos(a),1.07*sin(a),-1.42)
        tube([(0,0,-.73),end],.059,graphite)
        tube([(end[0]*.91,end[1]*.91,-1.36),end],.075,rubber)
    root.rotation_euler[1] = .1

def broadcast():
    part(-.61,.473,1.77,graphite,.09)
    part(-1.47,.405,.085,rubber)
    part(-.08,.491,.24,graphite,.04)
    part(.04,.48,.032,wire)
    part(.797,.56,1.49,foam,.176)
    part(.108,.535,.098,rubber)
    for side in (-1,1):
        part(-.22,.23,.219,graphite,x=side*.51,axis='x')
        part(-.22,.17,.078,wire,x=side*.629,axis='x')
        part(-.22,.129,.09,graphite,x=side*.65,axis='x')
    hanger(.64,-.22)

def hanger(offset,z,below=False):
    # The pivot axle is horizontal. The mic pitches independently inside the fork.
    from mathutils import Matrix
    across = Vector((.837,-.547,0)).normalized()
    pitch = .39 if below else .065
    axis = Vector((across.y,-across.x,pitch)).normalized()
    rotation = Matrix((across,axis.cross(across),axis)).transposed()
    root.rotation_euler = rotation.to_euler()
    root.location = (0,0,.25 if below else -.22)
    pivot = Vector((0,0,z))
    up = rotation.transposed() @ Vector((0,0,1))
    if below:
        up.negate()
    height = offset+.30
    bend = offset*.75
    points = []
    for side in (-1,1):
        end = pivot + Vector((side*offset,0,0))
        if side < 0:
            points.append(end)
        for i in range(17):
            t = (i if side<0 else 16-i)*pi/32
            x = side*(offset-bend+bend*cos(t))
            points.append(pivot+Vector((x,0,0))+up*(height-bend+bend*sin(t)))
        if side > 0:
            points.append(end)
    # Extrude a flat strap along the axle plane, with a continuous rounded bend.
    width = rotation.transposed() @ Vector((across.y,-across.x,0)) * .155
    vertices = [p+sign*width for p in points for sign in (-1,1)]
    faces = [(j,j+1,j+3,j+2) for j in range(0,len(vertices)-2,2)]
    mesh = bpy.data.meshes.new('Bent metal')
    mesh.from_pydata(vertices,[],faces)
    bracket = bpy.data.objects.new('Swivel yoke',mesh)
    scene.collection.objects.link(bracket)
    attach(bracket,graphite)
    for face in mesh.polygons:
        face.use_smooth = True
    solid = bracket.modifiers.new('Thickness','SOLIDIFY')
    solid.thickness,solid.offset = .063,0
    edge = bracket.modifiers.new('Rolled edge','BEVEL')
    edge.width,edge.segments = .017,3
    bracket.modifiers.new('Normals','WEIGHTED_NORMAL')
    for dz,r,h,mat in [(.055,.185,.135,graphite),(.242,.117,.31,wire),(.427,.173,.13,graphite),(.504,.165,.029,wire)]:
        x,y,level = pivot+up*(height+dz)
        socket = part(level,r,h,mat,.012,x=x,y=y)
        socket.rotation_euler = rotation.transposed().to_euler()

def tilt_capsule(previous,angle):
    for o in set(root.children)-previous:
        o.rotation_euler[1] += angle
        o.location.x,o.location.z = (o.location.x*cos(angle)+o.location.z*sin(angle),
                                   o.location.z*cos(angle)-o.location.x*sin(angle))

def mini():
    base(pearl,.78)
    stand = set(root.children)
    cap_shell(-.302,.692,1.30,pearl,True)
    grille(.882,.692,1.068,silver,rubber,True,60)
    part(.375,.7,.066,pearl)
    ring(.326,.696,.016,purple)
    part(-.2,.032,.018,chrome,y=-.688,axis='y')
    tilt_capsule(stand,.135)

def quad():
    base(graphite)
    yoke(.71,-.18,graphite)
    part(-.329,.44,1.002,graphite,.13)
    grille(.735,.455,1.29,graphite,red,count=37)
    for z in (.081,1.394):
        part(z,.47,.066,graphite)
    part(1.442,.424,.058,rubber)
    suspension(-.245,.597,.559,cord)
    part(-.622,.452,.122,graphite)
    part(-.713,.448,.029,rubber)

def wave():
    base(graphite)
    yoke(.692,.09,graphite)
    part(.31,0,2.171,graphite,.25,y=.031,box=(1.174,.768))
    part(.728,0,1.35,rubber,.22,y=-.016,box=(1.135,.81))
    part(-.32,0,.65,graphite,.132,y=-.09,box=(1.09,.626))
    # Cut diagonal strands to the rounded rectangular face.
    for sign in (-1,1):
        for i in range(-23,24):
            pts = []
            for n in range(121):
                x = (n-60)*.0085
                dz = x*sign+i*.049
                d = max(abs(x)-.32,0)**2+max(abs(dz)-.423,0)**2
                if d < .192**2:
                    pts.append((x,-.439+.2-sqrt(.04-d),.728+dz))
            if len(pts)>1:
                tube(pts,.0075,wire)
    knob(-.33,-.399,.175,silver)
    ring_led = [(.204*cos(a*pi/48),-.435,-.33+.204*sin(a*pi/48)) for a in range(97)]
    tube(ring_led,.014,purple)
    for i in range(-2,3):
        part(-.025,.016,.02,pearl,y=-.398,x=i*.095,axis='y')

def yeti():
    base(silver,.852)
    yoke(.717,.051,silver)
    stand = set(root.children)
    part(-.097,.562,1.35,silver,.132)
    grille(1,.572,.945,silver,rubber,True,54)
    part(.568,.586,.098,silver)
    ring(.523,.568,.012,chrome)
    knob(-.313,-.551,.15,graphite)
    knob(.202,-.557,.076,silver)
    part(.352,.021,.021,purple,y=-.56,axis='y')
    tilt_capsule(stand,.067)

def studio_condenser():
    part(-.48,.46,1.55,graphite,.055)
    part(-1.3,.24,.22,wire)
    grille(.815,.48,1.14,silver,rubber,count=42)
    part(1.38,.486,.075,silver)
    part(.24,.49,.114,wire)
    for x in (-.48,.48):
        part(.8,.037,1.15,silver,x=x)
    ring(.14,.46,.022,purple)
    suspension(-.61,.78,.62,wire)
    root.rotation_euler[1] = -.17

def desktop():
    base(graphite)
    part(-.94,.152,.7,wire)
    part(-.234,.616,.91,graphite,.18)
    grille(.741,.62,1.39,wire,rubber,True,48)
    ring(.05,.62,.021,purple)
    knob(-.26,-.602,.161,silver)

def podcast():
    part(-.54,.497,1.54,graphite,.12)
    part(-1.32,.258,.213,wire)
    part(.78,.535,1.32,foam,.215)
    ring(.112,.492,.025,purple)
    for side in (-1,1):
        part(-.19,.17,.24,graphite,x=side*.57,axis="x")
    hanger(.647,-.19)

def gaming():
    base(graphite)
    part(-.47,.182,1.55,graphite)
    part(.26,.538,2.1,graphite,.16)
    grille(.78,.56,1.19,graphite,rgb,count=38)
    part(1.377,.562,.118,graphite,.053)
    part(.181,.57,.082,graphite)
    suspension(-.222,.76,.557,rubber)
    knob(-.226,-.538,.183,wire)

def handheld():
    part(-.5,.272,1.88,graphite,.05)
    part(.42,.326,.263,rubber)
    part(-1.393,.29,.098,wire)
    grille(.986,.472,.973,silver,rubber,True,38)
    ring(.572,.45,.048,wire)
    ring(.33,.31,.023,purple)
    root.rotation_euler[1] = -.72

def panel():
    base(graphite)
    yoke(.715,.14,silver)
    part(.33,0,2.13,graphite,.212,box=(1.244,.74))
    for j in range(10):
        part(.209+.106*j,0,.053,wire,.023,y=-.38,box=(.94,.055))
    knob(-.304,-.38,.18,silver)
    part(-.004,0,.034,purple,.015,y=-.38,box=(.46,.036))


if __name__ == '__main__':
    generic = '--generic' in sys.argv
    builds = (gaming,podcast,studio_condenser,desktop,handheld,panel) if generic else (tripod,broadcast,mini,quad,wave,yeti)
    for i,build in enumerate(builds):
        if '--foam-only' in sys.argv and i!=1:
            continue
        scene.render.resolution_x = scene.render.resolution_y = 640 if i==1 else 512
        bpy.ops.object.empty_add()
        root = bpy.context.object
        build()
        camera.data.ortho_scale = 3.72 if i==1 else 3.55 if i==0 else 3.32
        if generic:
            camera.data.ortho_scale = 3.35
        scene.render.filepath = str(out/(('generic' if generic else 'blender')+str(i)+'.png'))
        bpy.ops.render.render(write_still=True)
        for obj in list(root.children):
            bpy.data.objects.remove(obj,do_unlink=True)
        bpy.data.objects.remove(root,do_unlink=True)
