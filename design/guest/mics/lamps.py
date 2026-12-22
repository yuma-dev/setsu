"""The lamps every mic picture is lit with: neutral ones, and the ones the app fills with the source's colour."""
import bpy

LAMPS = [
    ('neutral',(-4.5,-5,5),3.2,4.5,900),
    ('neutral',(-4.6,-1.2,1),.9,5.5,330),
    ('neutral',(.5,-7,-.5),3.5,5,95),
    ('neutral',(0,3,6),4,2,260),
    ('tinted',(4.6,.5,1.2),1.5,5.5,560),
    ('tinted',(3,3.6,2.2),1.6,5,620)]
glows = []  # emission sockets and their strength, only on in the coloured pass
groups = {'neutral':[],'tinted':[]}

def hang(aim):
    for group,pos,size,height,watts in LAMPS:
        bpy.ops.object.light_add(type='AREA',location=pos)
        light = bpy.context.object
        light.data.shape = 'RECTANGLE'
        light.data.size,light.data.size_y,light.data.energy = size,height,watts
        aim(light)
        groups[group].append(light)

def switch(scene,coloured):
    for group,lights in groups.items():
        for light in lights: light.hide_render = coloured != (group == 'tinted')
    for socket,strength in glows:
        socket.default_value = strength if coloured else 0
    scene.world.color = (0,0,0) if coloured else (.1,.1,.105)
    scene.view_settings.look = 'None'
    scene.view_settings.view_transform = 'Standard' if coloured else 'AgX'
    if not coloured: scene.view_settings.look = 'AgX - Medium High Contrast'
