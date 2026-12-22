import sys
from pathlib import Path
from math import sin, cos, pi, sqrt
import bpy
from mathutils import Vector

out = Path(sys.argv[sys.argv.index('--') + 1]).resolve()
out.mkdir(parents=True, exist_ok=True)
bpy.ops.wm.read_factory_settings(use_empty=True)
scene = bpy.context.scene
scene.render.engine = 'CYCLES'
scene.cycles.samples = 12
scene.cycles.max_bounces = 3
scene.cycles.use_denoising = True
scene.render.resolution_x = scene.render.resolution_y = 512
scene.render.resolution_percentage = 100
scene.render.film_transparent = True
scene.view_settings.view_transform = 'AgX'
scene.view_settings.look = 'AgX - Medium High Contrast'
scene.world = bpy.data.worlds.new('Studio')
scene.world.color = (.12,.12,.17)

def aim(o):
    o.rotation_euler = (-o.location).to_track_quat('-Z','Y').to_euler()

bpy.ops.object.camera_add(location=(3.6,-11,2.4))
camera = scene.camera = bpy.context.object
camera.data.type = 'ORTHO'
aim(camera)
for pos, size, height, watts, color in [
    ((-4,-4,5), 3, 5, 720, (1,.94,.92)),
    ((4,-3,1), 1, 5, 185, (.72,.76,1)),
    ((3,2,2), .75, 5, 620, (.49,.13,1)),
    ((-3,2,4), 2, 4, 570, (.67,.78,1)),
    ((0,-4,-3), 4, 1, 72, (.86,.77,1))]:
    bpy.ops.object.light_add(type='AREA',location=pos)
    light = bpy.context.object
    light.data.shape = 'RECTANGLE'
    light.data.size, light.data.size_y = size, height
    light.data.energy, light.data.color = watts, color
    aim(light)

def finish(name, rgb, metal=0, rough=.4, grain=0, glow=0):
    m = bpy.data.materials.new(name)
    m.use_nodes = True
    nodes, link = m.node_tree.nodes, m.node_tree.links.new
    shader = nodes.get('Principled BSDF').inputs
    shader['Base Color'].default_value = (*rgb,1)
    shader['Metallic'].default_value = metal
    shader['Roughness'].default_value = rough
    shader['Emission Color'].default_value = (*rgb,1)
    shader['Emission Strength'].default_value = glow
    if grain:
        noise = nodes.new('ShaderNodeTexNoise')
        noise.inputs['Scale'].default_value = 68 if grain > .3 else 130
        noise.inputs['Detail'].default_value = 2
        bump = nodes.new('ShaderNodeBump')
        bump.inputs['Strength'].default_value = grain
        bump.inputs['Distance'].default_value = .012
        link(noise.outputs['Fac'],bump.inputs['Height'])
        link(bump.outputs['Normal'],shader['Normal'])
    return m

graphite = finish('Anodized graphite',(.034,.033,.044),.78,.31,.09)
rubber = finish('Soft touch',(.009,.009,.014),0,.55)
foam = finish('Acoustic foam',(.014,.013,.018),0,.87)
pearl = finish('Pearl enamel',(.81,.8,.83),.2,.31)
silver = finish('Satin aluminium',(.52,.51,.55),.83,.32,.11)
chrome = finish('Bright trim',(.68,.68,.73),.95,.19)
wire = finish('Gunmetal wire',(.09,.084,.093),.86,.34)
purple = finish('Violet LED',(.47,.025,1),glow=3)
red = finish('Red diffuser',(1,.003,.012),glow=2.7)
cord = finish('Red elastic',(.61,.006,.014),.2,.42)
rgb = finish('RGB diffuser',(1,1,1),glow=3)
nodes, link = rgb.node_tree.nodes, rgb.node_tree.links.new
split = nodes.new('ShaderNodeSeparateXYZ')
link(nodes.new('ShaderNodeTexCoord').outputs['Generated'],split.inputs[0])
ramp = nodes.new('ShaderNodeValToRGB')
link(split.outputs['Z'],ramp.inputs[0])
stops = ramp.color_ramp.elements
stops[0].color, stops[1].color = (.01,.08,1,1),(.72,.002,1,1)
for z,c in [(.2,(0,.6,1)),(.38,(0,1,.36)),(.53,(1,.72,0)),(.72,(1,.015,.04)),(.88,(1,0,.4))]:
    stops.new(z).color = (*c,1)
for channel in ('Base Color','Emission Color'):
    link(ramp.outputs[0],nodes.get('Principled BSDF').inputs[channel])

# Reticulated foam: dark open cells, narrow lit struts and a recessed layer.
# Distances are fractions of a cell, so pore size and wall width are independent.
nodes,link = foam.node_tree.nodes,foam.node_tree.links.new
shader = nodes.get('Principled BSDF').inputs
shader['Sheen Weight'].default_value = .035
shader['Roughness'].default_value = .64
if Path(sys.argv[sys.argv.index('--python')+1]).name == 'sourced.py':
    coord = nodes.new('ShaderNodeNewGeometry').outputs['Position']
else:
    coord = nodes.new('ShaderNodeTexCoord').outputs['Object']

def cell_walls(scale,width,bright):
    cell = nodes.new('ShaderNodeTexVoronoi')
    cell.feature = 'DISTANCE_TO_EDGE'
    cell.inputs['Scale'].default_value = scale
    link(coord,cell.inputs['Vector'])
    ramp = nodes.new('ShaderNodeValToRGB')
    ramp.color_ramp.interpolation = 'EASE'
    wall,hole = ramp.color_ramp.elements
    wall.position,wall.color = .002,(bright,bright*.96,bright*1.04,1)
    hole.position,hole.color = width,(.001,.0009,.0013,1)
    link(cell.outputs['Distance'],ramp.inputs[0])
    return ramp.outputs[0]

mix = nodes.new('ShaderNodeMixRGB')
mix.blend_type = 'ADD'
mix.inputs[0].default_value = 1
link(cell_walls(50,.061,.118),mix.inputs[1])
link(cell_walls(68,.047,.027),mix.inputs[2])
link(mix.outputs[0],shader['Base Color'])
bump = nodes.new('ShaderNodeBump')
bump.inputs['Distance'].default_value = .025
bump.inputs['Strength'].default_value = .74
link(mix.outputs[0],bump.inputs['Height'])
link(bump.outputs[0],shader['Normal'])

