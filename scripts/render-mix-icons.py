"""Blender 5, run in background with -- <export-out directory>."""
import bpy as b, sys, os, math
from mathutils import Vector
from math import sin,cos,pi
out=sys.argv[-1]
os.makedirs(out,exist_ok=True)
b.ops.wm.read_factory_settings(use_empty=True)
scene=b.context.scene
scene.render.engine='CYCLES'
scene.cycles.samples=10
scene.cycles.use_denoising=True
scene.render.resolution_x=scene.render.resolution_y=480
scene.render.resolution_percentage=100
scene.render.film_transparent=True
scene.world=b.data.worlds.new('Studio')
scene.world.color=(.24,.24,.31)
scene.view_settings.view_transform='AgX'
scene.view_settings.look='AgX - Medium High Contrast'
def mat(name,c,m=.3,r=.32):
 a=b.data.materials.new(name); a.use_nodes=True
 p=a.node_tree.nodes.get('Principled BSDF')
 p.inputs['Base Color'].default_value=(*c,1)
 p.inputs['Metallic'].default_value=m
 p.inputs['Roughness'].default_value=r
 return a
shell=mat('Graphite',(.095,.107,.145),.64)
black=mat('Rubber',(.018,.021,.033),.08,.54)
mesh=mat('Foam',(.046,.052,.073),.18,.66)
silver=mat('Pearl',(.66,.7,.79),.69)
steel=mat('Titanium',(.28,.31,.4),.76)
iris=mat('Iris',(.34,.14,.95),.38,.21)
glass=mat('Glass',(.027,.018,.095),.61,.12)
def aim(o,pt=(0,0,0)):o.rotation_euler=(Vector(pt)-o.location).to_track_quat('-Z','Y').to_euler()
b.ops.object.camera_add(location=(4,-10,3.8))
cam=scene.camera=b.context.object
cam.data.type='ORTHO'
aim(cam)
for xyz,w,size,color in [((-4,-5,6),750,5,(1,.96,.93)),((4,2,4),950,4,(.66,.72,1)),((-4,2,1),480,3,(.76,.52,1)),((2,-4,-1),140,3,(.8,.85,1))]:
 b.ops.object.light_add(type='AREA',location=xyz)
 o=b.context.object;o.data.energy=w;o.data.shape='DISK';o.data.size=size;o.data.color=color;aim(o)
def finish(a,edge=0):
 o=b.context.object;o.parent=root;o.data.materials.append(a)
 if edge:
  mod=o.modifiers.new('Fillet','BEVEL');mod.width=edge;mod.segments=7
  mod.harden_normals=True
  o.modifiers.new('Normals','WEIGHTED_NORMAL')
 for p in o.data.polygons:p.use_smooth=True
 return o
def cyl(z,r,h,a,be=.025,x=0,y=0,axis='z'):
 b.ops.mesh.primitive_cylinder_add(vertices=64,radius=r,depth=h,location=(x,y,z),rotation=(pi/2 if axis=='y' else 0,pi/2 if axis=='x' else 0,0))
 return finish(a,be)
def box(x,y,z,w,d,h,a,be=.045):
 b.ops.mesh.primitive_cube_add(size=1,location=(x,y,z))
 o=b.context.object;o.dimensions=(w,d,h);b.ops.object.transform_apply(location=False,rotation=False,scale=True)
 return finish(a,be)
def tube(coords,r,a):
 cu=b.data.curves.new('Bend','CURVE');cu.dimensions='3D';cu.bevel_depth=r;cu.bevel_resolution=5;cu.use_fill_caps=True
 sp=cu.splines.new('POLY');sp.points.add(len(coords)-1)
 for p,co in zip(sp.points,coords):p.co=(*co,1)
 o=b.data.objects.new('Bend',cu);scene.collection.objects.link(o);o.parent=root;cu.materials.append(a)
def knob(x,y,z,r):
 cyl(z,r,.09,black,.018,x,y,'y');cyl(z,r*.81,.095,silver,.018,x,y-.03,'y')
 box(x,y-.082,z+r*.44,.027,.014,r*.47,black,.005)
def yoke(r,top,bottom):
 tube([(-r,0,top)]+[(r*sin(t),0,bottom-r*cos(t)) for t in [pi*(i/40-.5) for i in range(41)]]+[(r,0,top)],.06,steel)
 for sign in [-1,1]:
  cyl(top,.139,.24,black,.025,sign*(r-.04),0,'x')
  cyl(top,.093,.05,silver,.018,sign*(r+.09),0,'x')
def base(z):
 cyl(z,.65,.14,shell,.061);cyl(z+.06,.57,.047,steel,.017);cyl(z+.29,.095,.47,silver)
def grille(z,r,h):
 cyl(z,r,h,steel,.15)
 for i in range(8):cyl(z-.333+i*.092,r+.005,.042,black,.016)
 for i in range(8):
  a=i*pi/4
  cyl(z,.028,.79,silver,.012,r*cos(a),r*sin(a))
def start():
 global root
 b.ops.object.empty_add();root=b.context.object
def render(name,scale,tilt=0):
 root.rotation_euler[1]=tilt
 cam.data.ortho_scale=scale
 scene.render.filepath=os.path.join(out,name+'.png')
 b.ops.render.render(write_still=True)
 for o in list(root.children):b.data.objects.remove(o,do_unlink=True)
 b.data.objects.remove(root,do_unlink=True)
start()
cyl(-.26,.423,1.42,shell,.116);cyl(.365,.449,.1,iris);cyl(.45,.458,.078,silver)
cyl(.88,.493,.9,mesh,.224);cyl(-.994,.266,.16,black);cyl(-1.12,.21,.139,steel)
yoke(.553,-.26,-.59);cyl(-1.29,.132,.24,shell)
render('dynamic',3.24,-.58)
start()
grille(.711,.465,1.2);cyl(-.412,.477,1.27,silver,.077);cyl(.16,.486,.089,iris)
cyl(-1.089,.284,.154,steel);cyl(-1.226,.192,.15,black);knob(0,-.458,-.39,.136)
render('condenser',3.19,-.25)
start()
for s in [-1,1]:
 x=s*.975
 box(x,0,-.22,.164,.323,1.04,silver,.08)
 for dx,a,r,h in [(-.195,black,.599,.35),(.044,shell,.561,.31),(.217,steel,.453,.11),(.282,iris,.264,.04)]:
  cyl(-.49,r,h,a,.064 if h>.13 else .019,x+s*dx,0,'x')
for r,w,a in [(1.025,.114,shell),(.876,.09,black)]:
 tube([(r*sin(t),0,.227+r*cos(t)) for t in [pi*(i/64-.5) for i in range(65)]],w,a)
tube([(1.19,-.26,-.696),(1.14,-.59,-.84),(.97,-.93,-.9),(.73,-1.23,-.88),(.2,-1.52,-.72)],.057,steel)
box(.14,-1.52,-.714,.469,.23,.22,mesh,.102)
render('headset',3.36,-.09)
start()
box(0,.08,-.635,1.68,.73,.179,shell,.076);box(0,0,-.495,.63,.44,.33,steel)
box(0,0,.117,2.77,.692,1.18,steel,.285);box(0,-.294,.117,2.68,.25,1.083,black,.124)
for y,r,a in [(-.451,.5,shell),(-.54,.399,iris),(-.593,.345,black),(-.634,.273,glass)]:
 cyl(.117,r,.122,a,.042,0,y,'y')
for x in [-1,1]:
 for i in range(4):box(x+i*.076-.116,-.422,.13,.036,.03,.32,steel,.014)
render('webcam',3.34,-.1)
start()
box(.263,.18,-.34,.418,.24,1.33,steel,.116);box(.289,.048,-.48,.384,.078,1.109,silver,.037)
cyl(.18,.276,1.4,shell,.112);cyl(.47,.32,.113,iris);cyl(.91,.466,.849,mesh,.32)
cyl(-.57,.156,.31,black);cyl(-.747,.13,.11,steel)
tube([(0,0,-.77),(0,0,-1),(.04,0,-1.17),(.15,0,-1.29),(.34,0,-1.35),(.64,0,-1.35)],.064,black)
render('clip-on',3.15,-.39)
start()
base(-1.282);yoke(.585,.08,-.288);cyl(.38,.47,1.829,shell,.252)
for i in range(6):cyl(.592+i*.095,.475,.041,steel,.017)
cyl(.443,.472,.066,iris);knob(0,-.463,.023,.163)
render('usb',3.22)
