"""Blender 5 --background --python design/guest/mics/models.py -- export-out/mix-study"""
from pathlib import Path
import sys
import bpy as b
from math import sin, cos, pi

out = Path(sys.argv[-1]).resolve()
out.mkdir(parents=True,exist_ok=True)
b.ops.wm.read_factory_settings(use_empty=True)
s=b.context.scene
s.render.engine='CYCLES'
s.cycles.samples=6
s.cycles.use_denoising=True
s.render.resolution_x=s.render.resolution_y=320
s.render.resolution_percentage=100
s.render.film_transparent=True
s.world=b.data.worlds.new('Studio')
s.world.color=(.42,.42,.55)
def aim(o): o.rotation_euler=(-o.location).to_track_quat('-Z','Y').to_euler()
b.ops.object.camera_add(location=(4,-10,3))
cam=s.camera=b.context.object
cam.data.type='ORTHO'
cam.data.ortho_scale=3.55
aim(cam)
for xyz,w,color in [((-4,-5,6),850,(1,.92,.88)),((3,2,4),1050,(.58,.78,1)),((-4,2,1),480,(.86,.52,1))]:
 b.ops.object.light_add(type='AREA',location=xyz)
 o=b.context.object
 o.data.energy=w
 o.data.size=4
 o.data.color=color
 aim(o)

def part(z,r,h,ink,x=0,y=0,axis='z',edge=.04,rect=None):
 rot=(pi/2 if axis=='y' else 0,pi/2 if axis=='x' else 0,0)
 if rect:
  b.ops.mesh.primitive_cube_add(size=1,location=(x,y,z))
  o=b.context.object
  o.dimensions=(*rect,h)
  b.ops.object.transform_apply(location=False,rotation=False,scale=True)
 else:
  b.ops.mesh.primitive_cylinder_add(vertices=10 if flat else 64,radius=r,depth=h,location=(x,y,z),rotation=rot)
 o=b.context.object
 o.parent=root
 o.data.materials.append(palette[ink])
 bevel=o.modifiers.new('Round','BEVEL')
 bevel.width=edge
 bevel.segments=1 if flat else 8
 if not flat:
  for p in o.data.polygons:p.use_smooth=True
  o.modifiers.new('Normals','WEIGHTED_NORMAL')

def stand(radius=.8):
 part(-1.39,radius,.16,0,edge=.07)
 part(-1.15,.135,.48,1)

def fork(width,z):
 part(-.99,0,.14,1,rect=(2*width+.12,.18))
 for side in (-1,1):
  part((z-.99)/2,0,z+1.1,1,x=side*width,rect=(.14,.18))
  part(z,.16,.32,2,x=side*width,axis='x')

def body(i):
 if i==1:
  part(.12,.65,1.58,1,edge=.21)
  part(-.74,.61,.48,0,edge=.13)
  part(-.49,.65,.1,2)
  fork(.82,-.1)
  root.rotation_euler[1]=-.96
  root.rotation_euler[0]=.38
  part(1,.66,.85,1,edge=.27)
  part(-1.17,.18,.35,0)
  return
 if i==0:
  for a in (0,2*pi/3,4*pi/3):
   leg=part(-1.11,0,.14,1,rect=(1.34,.14))
   o=b.context.object
   o.rotation_euler=(0,.57,a)
   o.location=(.55*cos(a),.55*sin(a),-1.11)
  part(-.65,.21,.31,0)
  part(.42,.54,1.95,1,edge=.18)
  for n in range(7):part(.29+.14*n,.551,.09,2 if n<4 else 3)
  for z in (-.43,-.11):part(z,.78,.08,0)
  for n in range(8):part(-.27,.048,.32,0,.73*cos(n*pi/4),.73*sin(n*pi/4))
  return
 stand()
 if i==2:
  part(.03,.81,2.13,0,edge=.77)
  part(.62,.807,1.36,3,edge=.66)
  part(-.47,.07,.07,2,y=-.79,axis='y')
  return
 fork(.78,.06)
 if i==4:
  part(.34,0,2.16,0,rect=(1.32,.82),edge=.29)
  part(.72,0,1.38,1,y=-.032,rect=(1.22,.84),edge=.22)
  part(-.35,.23,.17,3,y=-.44,axis='y')
  for n in range(5):part(-.04,.032,.06,2,(n-2)*.105,-.419,'y')
 elif i==5:
  part(.11,.61,1.79,0,edge=.16)
  part(.99,.625,1.11,3,edge=.55)
  part(.69,.64,.12,1)
  for z,r in [(.33,.1),(-.28,.2)]:part(z,r,.12,1,y=-.61,axis='y')
 else:
  part(.27,.53,2.46,1,edge=.17)
  part(.64,.54,1.42,4,edge=.12)
  for n in range(9):part(.64,.025,1.37,1,.54*cos(n*.698),.54*sin(n*.698))
  for z in (-.61,.12):part(z,.71,.097,0)
  for n in range(8):
   part(-.245,.033,.81,3,.68*cos(n*pi/4),.68*sin(n*pi/4))
   b.context.object.rotation_euler[1]=.42*(-1)**n

for flat in (False,True):
 palette=[]
 for color in ([(.13,.19,.32),(.03,.05,.09),(.18,.95,.76),(.69,.84,1),(1,.11,.08)] if flat else
               [(.73,.64,1),(.146,.093,.29),(.98,.34,.15),(.96,.91,1),(.96,.08,.28)]):
  m=b.data.materials.new('Swatch')
  m.diffuse_color=(*color,1)
  m.use_nodes=True
  shader=m.node_tree.nodes.get('Principled BSDF')
  shader.inputs['Base Color'].default_value=(*color,1)
  shader.inputs['Metallic'].default_value=.55 if flat else .02
  shader.inputs['Roughness'].default_value=.32 if flat else .76
  palette.append(m)
 for i in range(6):
  b.ops.object.empty_add()
  root=b.context.object
  body(i)
  s.render.filepath=str(out/(('facet' if flat else 'clay')+str(i)+'.png'))
  b.ops.render.render(write_still=True)
  for o in list(root.children):b.data.objects.remove(o,do_unlink=True)
  b.data.objects.remove(root,do_unlink=True)

